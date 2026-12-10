import { A11yModule } from '@angular/cdk/a11y';
import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, ElementRef, OnDestroy, OnInit, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { Observable, forkJoin, of } from 'rxjs';
import { catchError, map } from 'rxjs/operators';

import { environment } from '../../../environments/environment'; // adjust the path to your project

import {
  QuizAnswer,
  QuizAttempt,
  QuizAttemptService,
  QuizQuestion,
  QuizQuestionType,
  QuizReview,
  QuizSection,
} from '../../services/quiz-attempt.service';

type QuestionState = 'answered' | 'unanswered' | 'visited' | 'marked' | 'idle';
type ReviewFilter = 'all' | 'correct' | 'incorrect';

interface PaletteItem {
  index: number;
  question: QuizQuestion;
  state: QuestionState;
  current: boolean;
  answered: boolean;
}

const SAVE_DELAY_CHOICE_MS = 500;
const SAVE_DELAY_TEXT_MS = 900;
/** Used for the countdown only when the server does not send `timeLimitSeconds`. */
const DEFAULT_SECONDS_PER_QUESTION = 60;

const TYPE_LABEL: Record<QuizQuestionType, string> = {
  SINGLE_ANSWER: 'Single choice',
  MULTIPLE_ANSWER: 'Multiple choice',
  SHORT_TEXT: 'Short answer',
};

/**
 * Learner "Attempt Quiz" screen (Sections bar, question card, timer, question palette, legend).
 * Answers are saved automatically (and on Next / Previous / Submit Section / Finish).
 * The quiz screen shows a countdown; the Score page shows the time taken.
 *
 * It can run in two ways:
 *  - as a routed page (ids come from the route params), or
 *  - embedded inside the Course content view (ids / thumbnail come from inputs, `leave` tells the parent where to go).
 */
@Component({
  selector: 'app-quiz-attempt',
  imports: [A11yModule, DatePipe],
  templateUrl: './quiz-attempt.html',
  styleUrl: './quiz-attempt.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'block min-h-0 lg:h-full',
    '(document:keydown.escape)': 'closeOverlays()',
  },
})
export class QuizAttemptPage implements OnInit, OnDestroy {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly api = inject(QuizAttemptService);

  // ---------- embedded mode (inputs fall back to the route params) ----------
  readonly courseIdIn = input<number | null>(null, { alias: 'courseId' });
  readonly sectionIdIn = input<number | null>(null, { alias: 'sectionId' });
  readonly bankIdIn = input<number | null>(null, { alias: 'bankId' });
  /** Course thumbnail passed by the Course content view (used when the attempt has no thumbnail of its own). */
  readonly thumbnail = input<string | null>(null);
  readonly embedded = input(false);
  /** Embedded only: 'course' = back to the course, a number = open that next course section. */
  readonly leave = output<'course' | number>();
  /** Embedded only: the quiz was submitted - the parent refreshes the learner's progress. */
  readonly quizFinished = output<void>();

  private courseId = 0;
  private courseSectionId = 0;
  private bankId = 0;

  // ---------- load state ----------
  protected readonly loading = signal(true);
  protected readonly loadError = signal<string | null>(null);
  protected readonly attempt = signal<QuizAttempt | null>(null);

  /** Image of the "Ready to take the quiz?" page: attempt thumbnail first, then the course thumbnail. */
  protected readonly thumbnailSrc = computed(() => {
    const own = this.attempt()?.thumbnailUrl;
    if (own) {
      // the backend may send a relative path like "/uploads/thumbnails/x.png"
      return /^(https?:|blob:|data:)/i.test(own) ? own : `${environment.apiBaseUrl}${own}`;
    }
    return this.thumbnail() || null;
  });

  // ---------- position ----------
  protected readonly sectionIndex = signal(0);
  protected readonly questionIndex = signal(0);

  // ---------- local answer state ----------
  protected readonly answers = signal<Record<number, QuizAnswer>>({});
  protected readonly textAnswerError = signal<string | null>(null);
  /** Answered, changed on screen but not saved on the server yet. */
  protected readonly dirtyIds = signal<ReadonlySet<number>>(new Set());
  /** Questions the learner has opened. */
  protected readonly visitedIds = signal<ReadonlySet<number>>(new Set());
  /** Questions marked for review. */
  protected readonly markedIds = signal<ReadonlySet<number>>(new Set());
  private readonly versions = new Map<number, number>();
  private readonly saveTimers = new Map<number, ReturnType<typeof setTimeout>>();

  // ---------- actions ----------
  protected readonly confirm = signal<'section' | 'finish' | null>(null);
  protected readonly busy = signal(false);
  protected readonly actionError = signal<string | null>(null);
  /** Full screen loader while the finished quiz is being submitted. */
  protected readonly submitting = signal(false);
  /** The time ran out and the quiz is being submitted automatically (changes the loader text). */
  protected readonly timeUp = signal(false);
  /** Validation error from Finish: keeps blocking until the learner changes an answer. */
  private readonly finishError = signal<string | null>(null);

  // ---------- Score page: View Summary ----------
  protected readonly reviewFilter = signal<ReviewFilter | null>(null);
  protected readonly review = signal<QuizReview | null>(null);
  protected readonly reviewLoading = signal(false);
  protected readonly reviewError = signal<string | null>(null);
  private reviewRequest = 0;

  private readonly numberedReview = computed(() =>
    (this.review()?.questions ?? []).map((question, index) => ({ question, number: index + 1 })),
  );
  protected readonly reviewStats = computed(() => {
    if (!this.review()) return null;
    const items = this.numberedReview();
    return {
      all: items.length,
      correct: items.filter((i) => i.question.correct).length,
      incorrect: items.filter((i) => !i.question.correct && i.question.answered).length,
      unanswered: items.filter((i) => !i.question.correct && !i.question.answered).length,
    };
  });
  protected readonly reviewTabs = computed(() => {
    const stats = this.reviewStats();
    return [
      { key: 'all' as ReviewFilter, label: 'All', count: stats?.all ?? 0 },
      { key: 'correct' as ReviewFilter, label: 'Correct', count: stats?.correct ?? 0 },
      { key: 'incorrect' as ReviewFilter, label: 'Incorrect', count: stats?.incorrect ?? 0 },
    ];
  });
  protected readonly reviewQuestions = computed(() => {
    const filter = this.reviewFilter();
    const items = this.numberedReview();
    if (filter === 'correct') return items.filter((i) => i.question.correct);
    if (filter === 'incorrect') return items.filter((i) => !i.question.correct && i.question.answered);
    return items;
  });

  // ---------- timer ----------
  protected readonly elapsedSeconds = signal(0);
  private timerHandle: ReturnType<typeof setInterval> | null = null;
  private timerBase = 0;
  private timerStartedAt = 0;
  private printFrame: HTMLIFrameElement | null = null;

  private readonly paletteHost = viewChild<ElementRef<HTMLDivElement>>('paletteHost');

  // ---------- derived ----------
  protected readonly sections = computed<QuizSection[]>(() => this.attempt()?.sections ?? []);
  protected readonly finished = computed(() => this.attempt()?.status === 'SUBMITTED');
  /** "Ready to take the quiz?" page: the learner has not pressed Start Quiz yet. */
  protected readonly notStarted = computed(() => this.attempt()?.status === 'NOT_STARTED');
  /** The Submit Section button only makes sense when the quiz has more than one section. */
  protected readonly multiSection = computed(() => this.sections().length > 1);
  protected readonly canRetest = computed(() => {
    const a = this.attempt();
    return !!a && a.status === 'SUBMITTED' && a.attemptNumber < a.maxAttempts;
  });
  protected readonly currentSection = computed<QuizSection | null>(() => this.sections()[this.sectionIndex()] ?? null);
  protected readonly currentQuestion = computed<QuizQuestion | null>(
    () => this.currentSection()?.questions[this.questionIndex()] ?? null,
  );
  protected readonly locked = computed(() => this.finished() || this.currentSection()?.submitted === true);
  protected readonly currentAnswer = computed<QuizAnswer>(() => {
    const q = this.currentQuestion();
    return (q && this.answers()[q.id]) || { optionIds: [], text: null };
  });
  protected readonly isFirst = computed(() => this.sectionIndex() === 0 && this.questionIndex() === 0);
  protected readonly isLast = computed(() => {
    const sectionsCount = this.sections().length;
    const section = this.currentSection();
    return !!section && this.sectionIndex() === sectionsCount - 1 && this.questionIndex() === section.questions.length - 1;
  });
  protected readonly typeLabel = computed(() => {
    const q = this.currentQuestion();
    return q ? TYPE_LABEL[q.type] : '';
  });

  /** Time taken (Score page and print). */
  protected readonly timerText = computed(() => this.formatTime(this.elapsedSeconds()));

  /** Time allowed: the server's limit (fallback only for an older server that does not send it). */
  private readonly timeLimitSeconds = computed(
    () => this.attempt()?.timeLimitSeconds || this.totalQuestions() * DEFAULT_SECONDS_PER_QUESTION,
  );

  /** Seconds left (quiz screen). */
  protected readonly remainingSeconds = computed(() => Math.max(0, this.timeLimitSeconds() - this.elapsedSeconds()));

  /** Time remaining (quiz screen). */
  protected readonly remainingText = computed(() => this.formatTime(this.remainingSeconds()));

  /** Last minute: the timer turns red. */
  protected readonly timeRunningOut = computed(() => this.remainingSeconds() <= 60);

  protected readonly palette = computed<PaletteItem[]>(() => {
    const section = this.currentSection();
    if (!section) return [];
    const current = this.questionIndex();
    return section.questions.map((question, index) => ({
      index,
      question,
      current: index === current,
      answered: this.hasAnswer(question.id),
      state: this.stateOf(question, section.submitted || this.finished(), index === current),
    }));
  });

  /** Share (0-100) of the Sections bar line after the current step that is filled. */
  protected readonly currentSectionProgress = computed(() => {
    const section = this.currentSection();
    if (!section || !section.questions.length) return 0;
    return Math.round(((this.questionIndex() + 1) / section.questions.length) * 100);
  });

  /** 0-1 share of the score ring that is filled. */
  protected readonly scoreFraction = computed(() => {
    const a = this.attempt();
    if (!a || !a.maxScore || a.maxScore <= 0 || a.score == null) return 0;
    return Math.max(0, Math.min(1, a.score / a.maxScore));
  });
  protected readonly scorePercent = computed(() => Math.round(this.scoreFraction() * 100));
  /** Ring circle (r = 125): visible arc length and the full length. */
  protected readonly ringDash = computed(() => {
    const length = 2 * Math.PI * 125;
    return `${(length * this.scoreFraction()).toFixed(2)} ${length.toFixed(2)}`;
  });

  protected readonly totalQuestions = computed(() => this.sections().reduce((n, s) => n + s.questions.length, 0));
  protected readonly unansweredTotal = computed(() =>
    this.sections().reduce((n, s) => n + s.questions.filter((q) => !this.hasAnswer(q.id)).length, 0),
  );
  protected readonly unansweredInSection = computed(
    () => this.currentSection()?.questions.filter((q) => !this.hasAnswer(q.id)).length ?? 0,
  );
  protected readonly markedTotal = computed(() => this.markedIds().size);
  protected readonly finishDisabled = computed(() => this.busy());
  /** Submit Section also needs all answers, because a submitted section can't be answered later. */
  protected readonly submitSectionDisabled = computed(
    () => this.locked() || this.busy() || this.unansweredInSection() > 0,
  );
  protected readonly nextDisabled = computed(() => this.isLast());

  ngOnInit(): void {
    const params = this.route.snapshot.paramMap;
    this.courseId = this.courseIdIn() ?? Number(params.get('courseId'));
    this.courseSectionId = this.sectionIdIn() ?? Number(params.get('sectionId'));
    this.bankId = this.bankIdIn() ?? Number(params.get('bankId'));
    if (!this.courseId || !this.courseSectionId || !this.bankId) {
      this.loading.set(false);
      this.loadError.set('This quiz could not be found.');
      return;
    }
    this.load();
  }

  ngOnDestroy(): void {
    this.stopTimer();
    this.printFrame?.remove();
    this.printFrame = null;
    // best effort: do not lose the last typed answers when the learner leaves the page
    this.saveTimers.forEach((handle) => clearTimeout(handle));
    this.saveTimers.clear();
    this.dirtyIds().forEach((id) => this.saveQuestion(id));
  }

  // ------------------------------------------------------------------
  // load
  // ------------------------------------------------------------------

  protected load(): void {
    this.loading.set(true);
    this.loadError.set(null);
    this.api.open(this.courseId, this.courseSectionId, this.bankId).subscribe({
      next: (attempt) => {
        this.applyAttempt(attempt);
        this.loading.set(false);
      },
      error: (error) => {
        this.loading.set(false);
        const message = (error?.error as { message?: string } | undefined)?.message;
        this.loadError.set(
          error?.status === 403 || error?.status === 404
            ? message || 'This quiz is not available.'
            : 'The quiz could not be loaded. Please try again.',
        );
      },
    });
  }

  /** Puts a server attempt on screen and resets every bit of local answer state (first load, Start Quiz, Retest). */
  private applyAttempt(attempt: QuizAttempt): void {
    this.saveTimers.forEach((handle) => clearTimeout(handle));
    this.saveTimers.clear();
    this.versions.clear();
    this.dirtyIds.set(new Set());
    this.resetReview();
    this.actionError.set(null);
    this.finishError.set(null);
    this.textAnswerError.set(null);
    this.confirm.set(null);
    this.submitting.set(false);
    this.timeUp.set(false);

    this.attempt.set(attempt);
    const saved: Record<number, QuizAnswer> = {};
    const visited = new Set<number>();
    for (const section of attempt.sections) {
      for (const q of section.questions) {
        saved[q.id] = { optionIds: q.answer?.optionIds ?? [], text: q.answer?.text ?? null };
      }
    }
    this.answers.set(saved);
    this.markedIds.set(this.readMarked(attempt));
    // resume on the first section that is not submitted yet
    const firstOpen = attempt.sections.findIndex((s) => !s.submitted);
    this.sectionIndex.set(firstOpen === -1 ? 0 : firstOpen);
    this.questionIndex.set(0);
    const first = this.currentQuestion();
    if (first) visited.add(first.id);
    this.visitedIds.set(visited);

    if (attempt.status === 'IN_PROGRESS') {
      this.startTimer(attempt.elapsedSeconds);
    } else {
      this.stopTimer();
      this.elapsedSeconds.set(attempt.elapsedSeconds);
    }
    if (attempt.status === 'SUBMITTED') this.loadReview();
  }

  /** "Start Quiz": the timer starts now. */
  protected startQuiz(): void {
    if (this.busy()) return;
    this.busy.set(true);
    this.actionError.set(null);
    this.api.start(this.courseId, this.courseSectionId, this.bankId).subscribe({
      next: (attempt) => {
        this.applyAttempt(attempt);
        this.busy.set(false);
      },
      error: (error) => this.failAction(error, 'The quiz could not be started. Please try again.'),
    });
  }

  /** "Retest": a new attempt (while attempts are left). */
  protected retest(): void {
    if (this.busy() || !this.canRetest()) return;
    this.busy.set(true);
    this.actionError.set(null);
    this.api.retest(this.courseId, this.courseSectionId, this.bankId).subscribe({
      next: (attempt) => {
        this.applyAttempt(attempt);
        this.busy.set(false);
      },
      error: (error) => this.failAction(error, 'The retest could not be started. Please try again.'),
    });
  }

  // ------------------------------------------------------------------
  // Score page actions
  // ------------------------------------------------------------------

  protected openReview(): void {
    this.reviewFilter.set('all');
    this.loadReview(); // normally already loaded in the background
  }

  protected setReviewFilter(filter: ReviewFilter): void {
    this.reviewFilter.set(filter);
  }

  private loadReview(): void {
    if (this.review() || this.reviewLoading()) return;
    const request = ++this.reviewRequest;
    this.reviewLoading.set(true);
    this.reviewError.set(null);
    this.api.review(this.courseId, this.courseSectionId, this.bankId).subscribe({
      next: (data) => {
        if (request !== this.reviewRequest) return;
        this.review.set(data);
        this.reviewLoading.set(false);
      },
      error: (error) => {
        if (request !== this.reviewRequest) return;
        this.reviewLoading.set(false);
        this.reviewError.set((error?.error as { message?: string } | undefined)?.message || 'The answers could not be loaded.');
      },
    });
  }

  private resetReview(): void {
    this.reviewRequest++;
    this.reviewFilter.set(null);
    this.review.set(null);
    this.reviewLoading.set(false);
    this.reviewError.set(null);
  }

  protected closeReview(): void {
    this.reviewFilter.set(null);
  }

  protected closeOverlays(): void {
    if (this.reviewFilter()) {
      this.closeReview();
    } else {
      this.closeConfirm();
    }
  }

  protected print(): void {
    const attempt = this.attempt();
    if (!attempt) return;
    this.printFrame?.remove();
    const frame = document.createElement('iframe');
    frame.title = 'Quiz print view';
    frame.setAttribute('aria-hidden', 'true');
    // off screen but with a real page size: a 0x0 frame can cut long print output in some browsers
    frame.style.position = 'fixed';
    frame.style.left = '-10000px';
    frame.style.top = '0';
    frame.style.width = '794px';
    frame.style.height = '1123px';
    frame.style.border = '0';
    this.printFrame = frame;
    document.body.appendChild(frame);
    const printWindow = frame.contentWindow;
    if (!printWindow) {
      frame.remove();
      this.printFrame = null;
      return;
    }
    if (attempt.status === 'SUBMITTED') {
      this.api.review(this.courseId, this.courseSectionId, this.bankId).pipe(
        catchError(() => of(null)),
      ).subscribe((review) => this.writePrintDocument(frame, printWindow, attempt, review));
      return;
    }
    this.writePrintDocument(frame, printWindow, attempt, null);
  }
  private writePrintDocument(
    frame: HTMLIFrameElement,
    printWindow: Window,
    attempt: QuizAttempt,
    quizReview: QuizReview | null,
  ): void {
    const reviewById = new Map((quizReview?.questions ?? []).map((question) => [question.id, question]));
    const summary = this.printSummary(attempt, quizReview);
    let number = 0;
    const sections = attempt.sections.map((section) => {
    const questions = section.questions.map((question) => { number += 1;
    const review = reviewById.get(question.id);
    const answer = this.answers()[question.id] ?? question.answer;
    let answerMarkup: string;
    if (question.type === 'SHORT_TEXT') {
          const text = review?.givenText ?? answer.text;
          answerMarkup = `<p><strong>Your answer:</strong> ${this.escapeHtml(text?.trim() || 'Not answered')}</p>`;
          if (review?.expectedAnswer) answerMarkup += `<p><strong>Correct answer:</strong> ${this.escapeHtml(review.expectedAnswer)}</p>`;
        } else {
          const selectedIds = new Set(review ? review.options.filter((option) => option.selected).map((option) => option.id) : answer.optionIds);
              answerMarkup = `<ul>${question.options.map((option) => {
          const selected = selectedIds.has(option.id);
          const correct = review?.options.find((item) => item.id === option.id)?.correct ?? false;
          const labels = [selected ? 'Your answer' : '', correct ? 'Correct answer' : ''].filter(Boolean).join(' · ');
            return `<li>${this.escapeHtml(option.text)}${labels ? ` <span class="label">— ${this.escapeHtml(labels)}</span>` : ''}</li>`;
          }).join('')}</ul>`;
          if (!selectedIds.size) answerMarkup += '<p><strong>Your answer:</strong> Not answered</p>';
        }
        return `<article><p class="meta">Question ${number} · ${this.escapeHtml(section.name)}</p><h2>${this.escapeHtml(question.text)}</h2>${answerMarkup}${review?.feedback ? `<p class="feedback"><strong>Feedback:</strong> ${this.escapeHtml(review.feedback)}</p>` : ''}</article>`;
      }).join('');
      return `<section><h1>${this.escapeHtml(section.name)}</h1>${questions}</section>`;
    }).join('');
    printWindow.document.open();
    printWindow.document.write(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${this.escapeHtml(attempt.bankName)} - Quiz answers</title><style>
      html,body{height:auto;overflow:visible}h1,h2,.meta{break-after:avoid}h2,li,p{overflow-wrap:anywhere}.summary{break-inside:avoid;border:1px solid #ddd;padding:8px 14px}.summary p{margin:4px 0}
      body{font:14px/1.5 Arial,sans-serif;color:#222;max-width:850px;margin:32px auto;padding:0 24px}h1{font-size:20px;border-bottom:1px solid #bbb;padding-bottom:8px}h2{font-size:16px;font-weight:600;margin:8px 0}article{break-inside:avoid;border-bottom:1px solid #ddd;padding:14px 0}.meta{font-size:12px;color:#666;margin:0}.label{font-size:12px;color:#28636c}li{margin:6px 0}.feedback{background:#f3f7f8;padding:8px}@media print{body{margin:0 auto;padding:0 12mm}section{break-after:auto}}
      </style></head><body><header><h1>${this.escapeHtml(attempt.bankName)}</h1><p>${this.escapeHtml(attempt.courseName)}</p></header>${summary}${sections}</body></html>`);
    printWindow.document.close();
    printWindow.addEventListener('afterprint', () => {
     frame.remove();
      if (this.printFrame === frame) {
        this.printFrame = null;
        }
      }, { once: true });
    printWindow.focus();
    // wait until the browser has laid out the whole document (large quizzes) before printing
    setTimeout(() => {
      if (this.printFrame === frame) printWindow.print();
    }, 300);
  }
  /** Quiz Summary block at the top of the printout (finished quiz only). */
  private printSummary(attempt: QuizAttempt, quizReview: QuizReview | null): string {
    if (attempt.status !== 'SUBMITTED') return '';
    const rows: [string, string][] = [];
    if (attempt.maxScore) rows.push(['Score', `${attempt.score ?? 0}/${attempt.maxScore}`]);
    if (quizReview) {
      rows.push(['Correct answers', String(quizReview.correctCount)]);
      rows.push(['Incorrect answers', String(quizReview.incorrectCount)]);
    }
    if (attempt.submittedAt) {
      rows.push(['Date submitted', new Date(attempt.submittedAt).toLocaleDateString('en-GB')]);
    }
    rows.push(['Attempts', `${this.pad(attempt.attemptNumber)}/${this.pad(attempt.maxAttempts)}`]);
    rows.push(['Time taken', `${this.timerText()} Hrs`]);
    return `<div class="summary">${rows
      .map(([label, value]) => `<p><strong>${this.escapeHtml(label)}:</strong> ${this.escapeHtml(value)}</p>`)
      .join('')}</div>`;
  }
  private escapeHtml(value: string | null | undefined): string {
    return (value ?? '').replace(/[&<>"']/g, (character) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[character] ?? character);
  }
  protected pad(n: number): string {
    return String(n).padStart(2, '0');
  }
  /** "Go to next unit" (next course section), or back to the course on the last unit. */
  protected goNextUnit(): void {
    const next = this.attempt()?.nextSectionId;
    if (this.embedded()) {
      this.leave.emit(next ?? 'course');
      return;
    }
    if (next) {
      void this.router.navigate(['/admin-dashboard', 'courses', this.courseId, 'sections', next, 'content']);
    } else {
      this.backToCourse();
    }
  }

  // ------------------------------------------------------------------
  // timer
  // ------------------------------------------------------------------

  private formatTime(total: number): string {
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return `${this.pad(h)}:${this.pad(m)}:${this.pad(s)}`;
  }

  private startTimer(baseSeconds: number): void {
    this.stopTimer();
    this.timerBase = baseSeconds;
    this.timerStartedAt = Date.now();
    this.elapsedSeconds.set(baseSeconds);
    this.timerHandle = setInterval(() => {
      this.elapsedSeconds.set(this.timerBase + Math.floor((Date.now() - this.timerStartedAt) / 1000));
      this.checkTimeUp();
    }, 1000);
    this.checkTimeUp(); // a resumed attempt may already be over time
  }

  /** Time is up: the quiz is submitted by itself (no confirmation dialog). */
  private checkTimeUp(): void {
    if (this.attempt()?.status !== 'IN_PROGRESS' || this.submitting() || this.busy()) return;
    if (!this.totalQuestions() || this.remainingSeconds() > 0) return;
    this.autoSubmit();
  }

  private autoSubmit(): void {
    this.stopTimer();
    this.timeUp.set(true);
    this.busy.set(true);
    this.actionError.set(null);
    this.confirm.set(null);
    this.submitting.set(true);
    // best effort: save what is still unsaved, then Finish no matter what (the server rejects saves after the time limit)
    this.flushAll().subscribe(() => this.finishQuiz());
  }

  private stopTimer(): void {
    if (this.timerHandle) {
      clearInterval(this.timerHandle);
      this.timerHandle = null;
    }
  }

  // ------------------------------------------------------------------
  // answering
  // ------------------------------------------------------------------

  protected isSelected(optionId: number): boolean {
    return this.currentAnswer().optionIds.includes(optionId);
  }

  protected selectOption(question: QuizQuestion, optionId: number): void {
    if (this.locked()) return;
    const current = this.answers()[question.id]?.optionIds ?? [];
    let next: number[];
    if (question.type === 'SINGLE_ANSWER') {
      next = [optionId];
    } else {
      next = current.includes(optionId) ? current.filter((id) => id !== optionId) : [...current, optionId];
    }
    this.setAnswer(question.id, { optionIds: next, text: null }, SAVE_DELAY_CHOICE_MS);
  }

  protected onTextInput(question: QuizQuestion, event: Event): void {
    if (this.locked()) return;
    const value = (event.target as HTMLTextAreaElement).value;
    if (!value.trim()) {
      this.textAnswerError.set(null); // empty or only spaces = not answered
    } else {
      this.textAnswerError.set(value.length >= 500 ? 'Maximum Length 500 Characters.' : null);
    }
    this.setAnswer(question.id, { optionIds: [], text: value }, SAVE_DELAY_TEXT_MS);
  }

  /** "Clear Response": removes everything selected / typed for the question. */
  protected clearResponse(question: QuizQuestion): void {
    if (this.locked() || !this.hasAnswer(question.id)) return;
    this.textAnswerError.set(null);
    const text = question.type === 'SHORT_TEXT' ? '' : null;
    this.setAnswer(question.id, { optionIds: [], text }, 0);
  }

  // ------------------------------------------------------------------
  // mark for review (kept in this browser, per attempt)
  // ------------------------------------------------------------------

  protected isMarked(questionId: number): boolean {
    return this.markedIds().has(questionId);
  }

  protected toggleMark(questionId: number): void {
    if (this.locked()) return;
    const next = new Set(this.markedIds());
    if (!next.delete(questionId)) next.add(questionId);
    this.markedIds.set(next);
    const attempt = this.attempt();
    if (!attempt) return;
    try {
      localStorage.setItem(this.markedKey(attempt), JSON.stringify([...next]));
    } catch {
      // storage blocked: the marks stay only while the page is open
    }
  }

  private markedKey(attempt: QuizAttempt): string {
    return `quiz-marked:${this.courseId}:${this.courseSectionId}:${this.bankId}:${attempt.attemptNumber}`;
  }

  private readMarked(attempt: QuizAttempt): ReadonlySet<number> {
    try {
      const key = this.markedKey(attempt);
      if (attempt.status !== 'IN_PROGRESS') {
        localStorage.removeItem(key);
        return new Set();
      }
      return new Set<number>(JSON.parse(localStorage.getItem(key) ?? '[]'));
    } catch {
      return new Set();
    }
  }

  private setAnswer(questionId: number, answer: QuizAnswer, saveDelayMs: number): void {
    this.answers.update((all) => ({ ...all, [questionId]: answer }));
    this.versions.set(questionId, (this.versions.get(questionId) ?? 0) + 1);
    this.dirtyIds.update((ids) => new Set(ids).add(questionId));
    this.actionError.set(null);
    this.finishError.set(null);
    const timer = this.saveTimers.get(questionId);
    if (timer) clearTimeout(timer);
    this.saveTimers.set(
      questionId,
      setTimeout(() => {
        this.saveTimers.delete(questionId);
        this.saveQuestion(questionId);
      }, saveDelayMs),
    );
  }

  /** Saves one question now. On failure it stays unsaved and is retried on the next change / action. */
  private saveQuestion(questionId: number): void {
    this.saveRequest(questionId).subscribe((ok) => {
      if (!ok) this.actionError.set('Some answers could not be saved. Check your connection and try again.');
    });
  }

  private saveRequest(questionId: number): Observable<boolean> {
    const timer = this.saveTimers.get(questionId);
    if (timer) {
      clearTimeout(timer);
      this.saveTimers.delete(questionId);
    }
    const answer = this.answers()[questionId] ?? { optionIds: [], text: null };
    const sentVersion = this.versions.get(questionId) ?? 0;
    return this.api
      .saveAnswer(this.courseId, this.courseSectionId, this.bankId, questionId, {
        optionIds: answer.optionIds,
        // only spaces is saved as blank, so the server also treats it as not answered
        text: answer.text?.trim() ? answer.text : '',
      })
      .pipe(
        map(() => {
          // only "saved" when nothing was typed / clicked while the request was running
          if ((this.versions.get(questionId) ?? 0) === sentVersion) {
            this.dirtyIds.update((ids) => {
              const next = new Set(ids);
              next.delete(questionId);
              return next;
            });
          }
          return true;
        }),
        catchError(() => of(false)),
      );
  }

  /** Saves every unsaved answer; resolves false if any of them failed. */
  private flushAll(): Observable<boolean> {
    const ids = [...this.dirtyIds()];
    if (!ids.length) return of(true);
    return forkJoin(ids.map((id) => this.saveRequest(id))).pipe(map((results) => results.every(Boolean)));
  }

  // ------------------------------------------------------------------
  // question state (palette)
  // ------------------------------------------------------------------

  protected hasAnswer(questionId: number): boolean {
    const a = this.answers()[questionId];
    return !!a && (a.optionIds.length > 0 || (a.text ?? '').trim().length > 0);
  }

  private stateOf(question: QuizQuestion, sectionClosed: boolean, current: boolean): QuestionState {
    if (this.markedIds().has(question.id)) return 'marked';
    if (this.hasAnswer(question.id)) return 'answered';
    if (sectionClosed) return 'unanswered';
    if (current) return 'visited';
    return this.visitedIds().has(question.id) ? 'unanswered' : 'idle';
  }

  protected paletteClass(item: PaletteItem): string {
    const ring = item.current ? ' ring-2 ring-[#2f7f8c] ring-offset-2' : '';
    switch (item.state) {
      case 'answered':
        return 'bg-[#61b7c5] text-white' + ring;
      case 'unanswered':
        return 'bg-[#ff5a5a] text-white' + ring;
      case 'visited':
        return 'bg-[#ffc94d] text-[#4a3a00]' + ring;
      case 'marked':
        return 'bg-[#8b6fd6] text-white' + ring;
      default:
        return 'bg-white text-[#8a9092]' + ring;
    }
  }

  protected paletteLabel(item: PaletteItem): string {
    const text: Record<QuestionState, string> = {
      answered: 'answered',
      unanswered: 'not answered',
      visited: 'visited',
      marked: item.answered ? 'marked for review, answered' : 'marked for review, not answered',
      idle: 'not visited',
    };
    return `Question ${item.index + 1}, ${text[item.state]}`;
  }

  // ------------------------------------------------------------------
  // navigation
  // ------------------------------------------------------------------

  private leaveCurrent(): void {
    const q = this.currentQuestion();
    if (q && this.dirtyIds().has(q.id)) this.saveQuestion(q.id);
  }

  private moveTo(sectionIndex: number, questionIndex: number): void {
    this.leaveCurrent();
    this.textAnswerError.set(null);
    this.sectionIndex.set(sectionIndex);
    this.questionIndex.set(questionIndex);
    const q = this.currentQuestion();
    if (q) this.visitedIds.update((ids) => new Set(ids).add(q.id));
    this.actionError.set(null);
  }

  protected goToQuestion(index: number): void {
    this.moveTo(this.sectionIndex(), index);
  }

  protected goToSection(index: number): void {
    if (index === this.sectionIndex()) return;
    this.moveTo(index, 0);
  }

  protected next(): void {
    const section = this.currentSection();
    if (!section || this.isLast()) return;
    this.textAnswerError.set(null);
    if (this.questionIndex() < section.questions.length - 1) {
      this.moveTo(this.sectionIndex(), this.questionIndex() + 1);
    } else {
      this.moveTo(this.sectionIndex() + 1, 0);
    }
  }

  protected previous(): void {
    if (this.isFirst()) return;
    if (this.questionIndex() > 0) {
      this.moveTo(this.sectionIndex(), this.questionIndex() - 1);
    } else {
      const previousSection = this.sections()[this.sectionIndex() - 1];
      this.moveTo(this.sectionIndex() - 1, Math.max(0, (previousSection?.questions.length ?? 1) - 1));
    }
  }

  protected scrollPalette(direction: -1 | 1): void {
    const el = this.paletteHost()?.nativeElement;
    el?.scrollBy({ top: direction * 56, behavior: 'smooth' });
  }

  // ------------------------------------------------------------------
  // submit section / finish
  // ------------------------------------------------------------------

  protected askSubmitSection(): void {
    if (this.submitSectionDisabled()) return;
    this.confirm.set('section');
  }

  /** Validates first; the confirmation dialog opens only when there is no error. */
  protected askFinish(): void {
    if (this.finished() || this.finishDisabled()) return;
    const blocked = this.finishError();
    if (blocked) {
      this.actionError.set(blocked);
      return;
    }
    this.busy.set(true);
    this.actionError.set(null);
    this.flushAll().subscribe((saved) => {
      this.busy.set(false);
      if (!saved) {
        this.actionError.set('Some answers could not be saved. Check your connection and try again.');
        return;
      }
      this.confirm.set('finish');
    });
  }

  protected closeConfirm(): void {
    if (!this.busy()) this.confirm.set(null);
  }

  protected confirmAction(): void {
    const kind = this.confirm();
    if (!kind || this.busy()) return;
    this.busy.set(true);
    this.actionError.set(null);
    if (kind === 'finish') {
      this.confirm.set(null);
      this.submitting.set(true);
    }
    this.flushAll().subscribe((saved) => {
      if (!saved) {
        this.busy.set(false);
        this.submitting.set(false);
        this.confirm.set(null);
        this.actionError.set('Some answers could not be saved. Check your connection and try again.');
        return;
      }
      if (kind === 'section') this.submitSection();
      else this.finishQuiz();
    });
  }

  private submitSection(): void {
    const section = this.currentSection();
    if (!section) {
      this.busy.set(false);
      return;
    }
    this.api.submitSection(this.courseId, this.courseSectionId, this.bankId, section.id).subscribe({
      next: (attempt) => {
        this.attempt.set(attempt);
        this.busy.set(false);
        this.confirm.set(null);
        if (this.sectionIndex() < attempt.sections.length - 1) this.moveTo(this.sectionIndex() + 1, 0);
      },
      error: (error) => this.failAction(error, 'The section could not be submitted. Please try again.'),
    });
  }

  private finishQuiz(): void {
    this.api.finish(this.courseId, this.courseSectionId, this.bankId).subscribe({
      next: (attempt) => {
        this.stopTimer();
        this.attempt.set(attempt);
        this.markedIds.set(this.readMarked(attempt));
        this.resetReview();
        this.loadReview();
        this.elapsedSeconds.set(attempt.elapsedSeconds);
        this.busy.set(false);
        this.submitting.set(false);
        this.quizFinished.emit();
      },
      error: (error) => {
        const fallback = 'The quiz could not be submitted. Please try again.';
        // only real validation errors keep blocking; 409 (race / already modified), network and server errors can be retried
        if ([400, 422].includes(error?.status)) this.finishError.set(error?.error?.message || fallback);
        this.failAction(error, fallback);
      },
    });
  }

  private failAction(error: { error?: { message?: string } } | undefined, fallback: string): void {
    this.busy.set(false);
    this.submitting.set(false);
    this.timeUp.set(false);
    this.confirm.set(null);
    this.actionError.set(error?.error?.message || fallback);
  }

  protected backToCourse(): void {
    if (this.embedded()) {
      this.leave.emit('course');
      return;
    }
    void this.router.navigate(['/admin-dashboard', 'courses', this.courseId, 'preview']);
  }
}