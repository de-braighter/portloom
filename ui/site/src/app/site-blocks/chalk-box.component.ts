import {
  Component,
  ElementRef,
  NgZone,
  computed,
  inject,
  signal,
  type AfterViewInit,
  type OnDestroy,
} from '@angular/core';
import {
  chalkCrosshairPath,
  chalkDashedPerimeterPath,
  chalkLinePath,
  chalkRectPath,
  chalkRingHatchPath,
} from './chalk-svg.js';

/**
 * Hand-drawn chalk box (`hatched` double-border with 45° chalk hatching,
 * or `single` chalk outline) sized 1:1 to its live DOM box via ResizeObserver.
 * Uses pure vector multi-pass chalk strokes (dust halo + solid core + porous chalk grain)
 * for crisp HiDPI rendering and sub-millisecond headless browser performance.
 */
@Component({
  selector: 'pl-chalk-box',
  standalone: true,
  inputs: ['variant', 'seed', 'joinLeft'],
  host: {
    class: 'pl-chalk-box d-block position-relative',
  },
  template: `
    <svg
      class="pl-chalk-svg-overlay"
      [attr.viewBox]="viewBox()"
      fill="none"
      aria-hidden="true"
    >
      <g stroke-linecap="round" stroke-linejoin="round">
        @if (variantSig() === 'hatched') {
          <!-- Soft chalk dust smudge halo -->
          <path
            [attr.d]="outerPath()"
            stroke="rgba(238, 245, 252, 0.16)"
            stroke-width="4.2"
          />
          <!-- Freehand 45° chalk hatching -->
          <path
            [attr.d]="hatchPath()"
            stroke="rgba(238, 245, 252, 0.44)"
            stroke-width="1.25"
            stroke-dasharray="5 1.4 8 1.8 3 1.5"
          />
          <!-- Outer chalk pass (base + porous dry-chalk grain) -->
          <path
            [attr.d]="outerPath()"
            stroke="rgba(244, 249, 253, 0.56)"
            stroke-width="1.65"
          />
          <path
            [attr.d]="outerPath()"
            stroke="rgba(250, 253, 255, 0.88)"
            stroke-width="1.35"
            stroke-dasharray="6 1.8 11 2.2 3 1.6 8 1.4"
          />
          <!-- Inner chalk pass -->
          <path
            [attr.d]="innerPath()"
            stroke="rgba(240, 246, 252, 0.52)"
            stroke-width="1.4"
          />
          <path
            [attr.d]="innerPath()"
            stroke="rgba(248, 252, 255, 0.82)"
            stroke-width="1.2"
            stroke-dasharray="7 2 4 1.6 9 1.8"
          />
        } @else {
          <path
            [attr.d]="singlePath()"
            stroke="rgba(238, 245, 252, 0.14)"
            stroke-width="3.8"
          />
          <path
            [attr.d]="singlePath()"
            stroke="rgba(240, 246, 252, 0.5)"
            stroke-width="1.5"
          />
          <path
            [attr.d]="singlePath()"
            stroke="rgba(248, 252, 255, 0.82)"
            stroke-width="1.25"
            stroke-dasharray="6 1.8 10 2.1 4 1.6"
          />
        }
        @if (dividerPath(); as divD) {
          <path
            [attr.d]="divD"
            stroke="rgba(238, 245, 252, 0.52)"
            stroke-width="1.25"
            stroke-dasharray="5 1.8 9 2 3 1.6"
          />
        }
      </g>
    </svg>
    <div class="pl-chalk-box-content position-relative">
      <ng-content />
    </div>
  `,
})
export class PlChalkBoxComponent implements AfterViewInit, OnDestroy {
  protected readonly variantSig = signal<'hatched' | 'single'>('hatched');
  protected readonly seedSig = signal<number>(101);
  protected readonly joinLeftSig = signal<boolean>(false);
  protected readonly widthSig = signal<number>(260);
  protected readonly heightSig = signal<number>(72);
  protected readonly dividerYSig = signal<number | null>(null);

  set variant(v: 'hatched' | 'single') {
    this.variantSig.set(v || 'hatched');
  }
  set seed(v: number) {
    this.seedSig.set(Number(v) || 101);
  }
  set joinLeft(v: boolean) {
    this.joinLeftSig.set(Boolean(v));
  }

  private readonly hostRef: ElementRef<HTMLElement> = inject(ElementRef);
  private readonly ngZone = inject(NgZone);
  private ro?: ResizeObserver;

  protected readonly viewBox = computed(() => `0 0 ${this.widthSig()} ${this.heightSig()}`);

  protected readonly outerPath = computed(() =>
    chalkRectPath(3, 3, Math.max(20, this.widthSig() - 6), Math.max(16, this.heightSig() - 6), this.seedSig()),
  );

  protected readonly innerPath = computed(() =>
    chalkRectPath(
      9.5,
      9.5,
      Math.max(12, this.widthSig() - 19),
      Math.max(10, this.heightSig() - 19),
      this.seedSig() + 71,
      1.2,
      2.0,
    ),
  );

  protected readonly hatchPath = computed(() =>
    chalkRingHatchPath(this.widthSig(), this.heightSig(), 3, 6.5, 5.8, this.seedSig() + 137),
  );

  protected readonly singlePath = computed(() => {
    const w = this.widthSig();
    const h = this.heightSig();
    const s = this.seedSig();
    if (this.joinLeftSig()) {
      return [
        chalkLinePath(1, 3, w - 3, 3, s + 11, 1.4, 2.2),
        chalkLinePath(w - 3, 3, w - 3, h - 3, s + 23, 1.4, 2.2),
        chalkLinePath(w - 3, h - 3, 1, h - 3, s + 37, 1.4, 2.2),
      ].join(' ');
    }
    return chalkRectPath(3, 3, Math.max(20, w - 6), Math.max(16, h - 6), s, 1.4, 2.3);
  });

  protected readonly dividerPath = computed(() => {
    const dy = this.dividerYSig();
    if (dy === null) return '';
    const inset = this.variantSig() === 'hatched' ? 10.5 : 4;
    return chalkLinePath(inset, dy, Math.max(inset + 8, this.widthSig() - inset), dy, this.seedSig() + 211, 1.15, 1.2);
  });

  ngAfterViewInit(): void {
    this.measure();
    if (typeof ResizeObserver !== 'undefined') {
      this.ngZone.runOutsideAngular(() => {
        this.ro = new ResizeObserver(() => {
          const changed = this.measureOutside();
          if (changed) {
            this.ngZone.run(() => {});
          }
        });
        this.ro.observe(this.hostRef.nativeElement);
      });
    }
  }

  ngOnDestroy(): void {
    this.ro?.disconnect();
  }

  private measure(): void {
    this.measureOutside();
  }

  private measureOutside(): boolean {
    const el = this.hostRef.nativeElement;
    const rect = el.getBoundingClientRect();
    const w = Math.max(32, Math.round(rect.width || el.offsetWidth || 260));
    const h = Math.max(24, Math.round(rect.height || el.offsetHeight || 72));
    let changed = false;
    if (Math.abs(w - this.widthSig()) >= 2) {
      this.widthSig.set(w);
      changed = true;
    }
    if (Math.abs(h - this.heightSig()) >= 2) {
      this.heightSig.set(h);
      changed = true;
    }

    const dividerEl = el.querySelector<HTMLElement>('[data-pl-chalk-divider]');
    let nextDivY: number | null = null;
    if (dividerEl && rect.height > 0) {
      const divRect = dividerEl.getBoundingClientRect();
      const relY = Math.round(divRect.bottom - rect.top);
      if (relY > 8 && relY < h - 8) {
        nextDivY = relY;
      }
    }
    const prevDivY = this.dividerYSig();
    if (nextDivY !== prevDivY && (nextDivY === null || prevDivY === null || Math.abs(nextDivY - prevDivY) >= 2)) {
      this.dividerYSig.set(nextDivY);
      changed = true;
    }
    return changed;
  }
}

/**
 * Hand-drawn dashed chalk bounding frame with 4 hand-sketched corner crosshairs (`⌖`).
 */
@Component({
  selector: 'pl-chalk-frame',
  standalone: true,
  inputs: ['seed'],
  host: {
    class: 'pl-chalk-frame d-block position-relative',
  },
  template: `
    <svg
      class="pl-chalk-svg-overlay"
      [attr.viewBox]="viewBox()"
      fill="none"
      aria-hidden="true"
    >
      <g stroke-linecap="round" stroke-linejoin="round">
        <path
          [attr.d]="dashedPath()"
          stroke="rgba(238, 245, 252, 0.48)"
          stroke-width="1.35"
        />
        <path
          [attr.d]="crosshairsPath()"
          stroke="rgba(238, 245, 252, 0.16)"
          stroke-width="3.6"
        />
        <path
          [attr.d]="crosshairsPath()"
          stroke="rgba(246, 250, 254, 0.86)"
          stroke-width="1.35"
          stroke-dasharray="5 1.4 8 1.6"
        />
      </g>
    </svg>
    <div class="position-relative">
      <ng-content />
    </div>
  `,
})
export class PlChalkFrameComponent implements AfterViewInit, OnDestroy {
  protected readonly seedSig = signal<number>(503);
  protected readonly widthSig = signal<number>(540);
  protected readonly heightSig = signal<number>(280);

  set seed(v: number) {
    this.seedSig.set(Number(v) || 503);
  }

  private readonly hostRef: ElementRef<HTMLElement> = inject(ElementRef);
  private readonly ngZone = inject(NgZone);
  private ro?: ResizeObserver;

  protected readonly viewBox = computed(() => `0 0 ${this.widthSig()} ${this.heightSig()}`);

  protected readonly dashedPath = computed(() => {
    const pad = 12;
    return chalkDashedPerimeterPath(
      pad,
      pad,
      Math.max(40, this.widthSig() - pad * 2),
      Math.max(40, this.heightSig() - pad * 2),
      11,
      this.seedSig(),
    );
  });

  protected readonly crosshairsPath = computed(() => {
    const pad = 12;
    const w = this.widthSig();
    const h = this.heightSig();
    const s = this.seedSig();
    return [
      chalkCrosshairPath(pad, pad, 6.2, s + 17),
      chalkCrosshairPath(w - pad, pad, 6.2, s + 43),
      chalkCrosshairPath(pad, h - pad, 6.2, s + 79),
      chalkCrosshairPath(w - pad, h - pad, 6.2, s + 113),
    ].join(' ');
  });

  ngAfterViewInit(): void {
    this.measureOutside();
    if (typeof ResizeObserver !== 'undefined') {
      this.ngZone.runOutsideAngular(() => {
        this.ro = new ResizeObserver(() => {
          if (this.measureOutside()) {
            this.ngZone.run(() => {});
          }
        });
        this.ro.observe(this.hostRef.nativeElement);
      });
    }
  }

  ngOnDestroy(): void {
    this.ro?.disconnect();
  }

  private measureOutside(): boolean {
    const el = this.hostRef.nativeElement;
    const rect = el.getBoundingClientRect();
    const w = Math.max(80, Math.round(rect.width || el.offsetWidth || 540));
    const h = Math.max(60, Math.round(rect.height || el.offsetHeight || 280));
    let changed = false;
    if (Math.abs(w - this.widthSig()) >= 2) {
      this.widthSig.set(w);
      changed = true;
    }
    if (Math.abs(h - this.heightSig()) >= 2) {
      this.heightSig.set(h);
      changed = true;
    }
    return changed;
  }
}
