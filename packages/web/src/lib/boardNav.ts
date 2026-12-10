/**
 * 盤の手送り（◀ ▶ ≪ ≫ と ← → Home End・Escape）の振り分けと、棋譜詳細の手送り。描画に触れない純粋な部分。
 *
 * 🔒 **ボタンとキーは同じ振り分け（{@link routeNav}）を通る**: 選択待ちの取り消し・再生中は何もしない・検討中の undo / redo は
 * どちらも同じ。違うのは盤の持ち主の手送りだけで、棋譜詳細の分岐中は、盤の ◀ ▶ が本筋を送り（{@link kifuMainMove}）、
 * ← → が読み筋の中を動く（{@link kifuNavMove}。決定・2026-12-11）。ボタンが押せるのは、押して何かが起きるときだけ。
 *
 * 使う側: 検討盤（`components/StudyBoard.tsx`）・棋譜詳細（`ShogiBoard.tsx`）・出題（`DrillRunner.tsx`）。
 */
import type { NavAction } from './keyboardNav';

/** 手送りの入力。Escape は成 / 不成の選択待ちの取り消しにだけ使う */
export type NavInput = NavAction | 'escape';

/** 検討盤の今の状態のうち、手送りの振り分けに効くもの */
export interface NavStudyState {
  /** 検討中（駒を動かした後。`isStudying`） */
  studying: boolean;
  /** 「評価する」の読み筋を再生中 */
  replaying: boolean;
  /** 成 / 不成の選択待ち */
  choosing: boolean;
  canUndo: boolean;
  canRedo: boolean;
}

export type StudyOp = 'undo' | 'redo' | 'undoAll' | 'redoAll';

/** 手送りの入力を何に振り向けるか。null は何も起きない（ボタンは押せない） */
export type NavRoute =
  | { kind: 'cancelChoice' }
  | { kind: 'study'; op: StudyOp }
  | { kind: 'base'; action: NavAction }
  | null;

const STUDY_OPS: Record<NavAction, StudyOp> = {
  back: 'undo',
  forward: 'redo',
  first: 'undoAll',
  last: 'redoAll',
};

/**
 * 手送りの入力の行き先。
 *
 * 1. 成 / 不成の選択待ちなら、どの入力もその手の取り消し（Escape も。prd/12 §3.2。出題も同じ。決定・2026-12-10）
 * 2. Escape はそれ以外では何もしない
 * 3. 読み筋の再生中は何もしない（検討中でも、検討を始める前でも。決定・2026-12-10）。手送りを引き金にすると、
 *    見ている読み筋と別の履歴が動く（prd/12 §3.2）
 * 4. 検討中は undo / redo（prd/12 §3.1）。戻せない・進めないなら何もしない
 * 5. それ以外は盤の持ち主の手送り（棋譜の手送り・出題の手順の再生）。`baseCan` が false なら何もしない
 */
export function routeNav(
  study: NavStudyState,
  input: NavInput,
  baseCan: (action: NavAction) => boolean,
): NavRoute {
  if (study.choosing) return { kind: 'cancelChoice' };
  if (input === 'escape') return null;
  if (study.replaying) return null;
  if (study.studying) {
    const can = input === 'back' || input === 'first' ? study.canUndo : study.canRedo;
    return can ? { kind: 'study', op: STUDY_OPS[input] } : null;
  }
  return baseCan(input) ? { kind: 'base', action: input } : null;
}

/** 棋譜詳細の「どこを見ているか」（`ShogiBoard` の state） */
export interface KifuNavState {
  moveIndex: number;
  /** 辿っている候補手の順位。分岐していなければ null */
  branchRank: number | null;
  /** 読み筋を進めた手数（画面の状態。読み筋が短くなると、その長さより長いことがある） */
  branchDepth: number;
}

/** 手送りの結果。`main` は本筋の手数へ移る（分岐は解除）、`branch` は分岐の中を動く（rank が null なら本筋へ戻る） */
export type KifuNavMove =
  | { kind: 'main'; moveIndex: number }
  | { kind: 'branch'; rank: number | null; depth: number };

/**
 * 棋譜詳細の**キー**の手送り 1 回ぶん（← → Home End。prd/05 §2.1）。動かないなら null。
 *
 * - 分岐を辿っている間の ← → は分岐の中を 1 手ずつ動く。先頭で ← を押すと本筋へ戻る（読み筋の末尾で → は何もしない）
 * - Home End は常に本筋の端へ（分岐は解除）
 * - 分岐の順位だけが残っている（読み筋が解析の更新で消えた）ときは、端でも本筋へ戻せる
 *
 * `branchPvLength` は今の順位の読み筋の長さ（候補が無ければ null）。
 */
export function kifuNavMove(
  nav: KifuNavState,
  ctx: { totalMoves: number; branchPvLength: number | null },
  action: NavAction,
): KifuNavMove | null {
  const depth = Math.min(nav.branchDepth, ctx.branchPvLength ?? 0);
  const active = nav.branchRank !== null && depth > 0;
  const toMain = (moveIndex: number): KifuNavMove | null =>
    moveIndex !== nav.moveIndex || nav.branchRank !== null ? { kind: 'main', moveIndex } : null;
  switch (action) {
    case 'back':
      if (active) return depth <= 1 ? { kind: 'branch', rank: null, depth: 0 } : { kind: 'branch', rank: nav.branchRank, depth: depth - 1 };
      return toMain(Math.max(0, nav.moveIndex - 1));
    case 'forward':
      if (active) return depth < (ctx.branchPvLength ?? 0) ? { kind: 'branch', rank: nav.branchRank, depth: depth + 1 } : null;
      return toMain(Math.min(ctx.totalMoves, nav.moveIndex + 1));
    case 'first':
      return toMain(0);
    case 'last':
      return toMain(ctx.totalMoves);
  }
}

/**
 * 棋譜詳細の**盤のボタン**（◀ ▶ ≪ ≫）の手送り 1 回ぶん。動かないなら null。
 *
 * 🔒 **盤のボタンは本筋を送る**（決定・2026-12-11。他の将棋アプリと同じ感覚）。分岐を辿っている間でも本筋の ±1・端へ移り、
 * 1 回で分岐を抜ける。読み筋の中を動くのは、候補手の読み筋の ◀ ▶（{@link kifuBranchForward} / {@link kifuBranchBack}）と
 * ← → キー（{@link kifuNavMove}）
 */
export function kifuMainMove(
  nav: KifuNavState,
  ctx: { totalMoves: number },
  action: NavAction,
): KifuNavMove | null {
  const to =
    action === 'back'
      ? Math.max(0, nav.moveIndex - 1)
      : action === 'forward'
        ? Math.min(ctx.totalMoves, nav.moveIndex + 1)
        : action === 'first'
          ? 0
          : ctx.totalMoves;
  return to !== nav.moveIndex || nav.branchRank !== null ? { kind: 'main', moveIndex: to } : null;
}

/**
 * 盤の持ち主の局面が変わったとき、検討盤を作り直すか（`StudyBoard`）。
 *
 * - `discardKey` が変わったら、検討中でも捨てて作り直す（出題の解答後に手順を叩いた。prd/13 §7.12）
 * - `baseKey`（どこを見ているか）が変わったら、検討していなければ作り直す
 * - 🔴 **検討中は `baseKey` が変わっても捨てない**（決定・2026-12-10）。検討中は手送りできないので、変わるのは
 *   解析の更新（読み筋が短くなる・候補が消える）だけで、検討を抜けるのは「棋譜に戻る」だけ（prd/12 §3.1）。
 *   戻った後（検討していない）に、その時の局面で作り直す
 */
export function shouldRecreateStudy(
  seen: { baseKey: string; discardKey: string },
  now: { baseKey: string; discardKey: string },
  studying: boolean,
): boolean {
  if (seen.discardKey !== now.discardKey) return true;
  return seen.baseKey !== now.baseKey && !studying;
}

/**
 * 候補手一覧の「読み筋を進む」（`ShogiBoard` の `onBranchForward`）。別の順位なら 1 手目から入り直す。
 * 読み筋の末尾・読み筋が無い候補では何もしない
 */
export function kifuBranchForward(nav: KifuNavState, rank: number, pvLength: number): KifuNavMove | null {
  if (pvLength <= 0) return null;
  if (nav.branchRank !== rank) return { kind: 'branch', rank, depth: 1 };
  const depth = Math.min(nav.branchDepth, pvLength);
  return depth < pvLength ? { kind: 'branch', rank, depth: depth + 1 } : null;
}

/** 候補手一覧の「読み筋を戻る」。辿っていない順位では何もしない。先頭で戻ると本筋へ */
export function kifuBranchBack(nav: KifuNavState, rank: number, pvLength: number): KifuNavMove | null {
  if (nav.branchRank !== rank) return null;
  const depth = Math.min(nav.branchDepth, pvLength);
  return depth <= 1 ? { kind: 'branch', rank: null, depth: 0 } : { kind: 'branch', rank, depth: depth - 1 };
}

/** 手送りの入力元（盤のボタンか、キーか） */
export type NavVia = 'button' | 'key';
