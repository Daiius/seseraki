import { useEffect, type ReactNode } from 'react';
import clsx from 'clsx';
import {
  ChevronDoubleLeftIcon,
  ChevronDoubleRightIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
} from './icons';
import { PvLine } from './CandidateLine';
import { useDisplaySize } from '../lib/displaySize';
import { controlButtonsOf } from '../lib/touchTargets';
import { isNavIgnored, navActionOf, type NavAction } from '../lib/keyboardNav';
import { canStep, lineTexts, stepCursor, type ReplayCursor, type ReplayLine } from '../lib/drillReplay';
import { EvaluateButton } from './BoardControls';
import type { StudyControls } from './StudyBoard';

/*
  出題の手順の再生（prd/13 §7.9）。盤の下の送りの行と、手順 1 本の表示。
  🔒 **棋譜再生画面と同じ感覚にする**——キーの判定は `lib/keyboardNav.ts`、手順の外枠と太字の規則は `CandidateLine.tsx` の `PvLine`、
  ボタンの寸法は `lib/touchTargets.ts` を棋譜側と共用する。状態（どの手順の何手目）は `DrillRunner` が持つ。
  ⚠ 送りの行そのものは `BoardControls` と別にしている——あちらは検討の undo / redo・スライダー・反転・評価と一体で、
  出題の再生には要らない
*/

/**
 * 盤の下の送りの行（≪ ◀ n/N ▶ ≫）。再生に入っていなければ位置を `–` にする。
 *
 * 解答後は盤が検討盤になる（prd/13 §7.12）ので、`study` を渡すと**棋譜詳細のコントローラー行と同じ切り替え**をする:
 * 検討中は ≪ ◀ ▶ ≫ が検討の起点・undo・redo・最後へになり（位置は「検討」）、行の右端に「評価する」を常に置く
 */
export function ReplayControls({
  lines,
  cursor,
  onMove,
  study,
}: {
  lines: readonly ReplayLine[];
  cursor: ReplayCursor | null;
  onMove: (next: ReplayCursor) => void;
  /** 解答後の検討の操作（解く前・詰将棋の途中の間違いの再生では渡さない） */
  study?: StudyControls;
}) {
  const { displaySize } = useDisplaySize();
  const btn = controlButtonsOf(displaySize.controlSize);
  const length = lines[cursor?.line ?? 0]?.moves.length ?? 0;
  const studying = study?.studying ?? false;
  /** 検討中の割り当て（`BoardControls` と同じ。成 / 不成の選択待ちの振り替えは各操作が持つ） */
  const studyOps: Record<NavAction, { run: () => void; enabled: boolean; title: string }> | null =
    study && studying
      ? {
          first: { run: study.undoAll, enabled: study.canUndo, title: '検討の最初へ (Home)' },
          back: { run: study.undo, enabled: study.canUndo, title: '検討を1手戻す (←)' },
          forward: { run: study.redo, enabled: study.canRedo, title: '戻したのをやり直す (→)' },
          last: { run: study.redoAll, enabled: study.canRedo, title: '検討の最後へ (End)' },
        }
      : null;
  const go = (action: NavAction) => {
    if (studyOps) return studyOps[action].run();
    const next = stepCursor(lines, cursor, action);
    if (next) onMove(next);
  };
  const button = (action: NavAction, className: string, title: string, label: string, icon: ReactNode) => (
    <button
      type="button"
      className={clsx(className, 'btn-outline')}
      onClick={() => go(action)}
      disabled={studyOps ? !studyOps[action].enabled : !canStep(lines, cursor, action)}
      title={studyOps ? studyOps[action].title : title}
      aria-label={studyOps ? studyOps[action].title.replace(/ \(.*\)$/, '') : label}
    >
      {icon}
    </button>
  );
  return (
    <div className="flex items-center gap-2 max-w-3xl no-tap-select">
      {button('first', btn.icon, '手順の最初へ (Home)', '手順の最初へ', <ChevronDoubleLeftIcon />)}
      {button('back', btn.iconFlex, '1 手戻る (←)', '1 手戻る', <ChevronLeftIcon />)}
      <span className="text-sm font-mono text-base-content/60 w-14 text-center shrink-0">
        {studying ? '検討' : `${cursor ? cursor.position : '–'}/${length}`}
      </span>
      {button('forward', btn.iconFlex, '1 手進む (→)', '1 手進む', <ChevronRightIcon />)}
      {button('last', btn.icon, '手順の最後へ (End)', '手順の最後へ', <ChevronDoubleRightIcon />)}
      {study && <EvaluateButton study={study} />}
    </div>
  );
}

/** ← → Home End で再生を送る（棋譜側と同じキー・同じ除外。`lib/keyboardNav.ts`）。手順が無い間は何もしない */
export function useReplayKeys(
  lines: readonly ReplayLine[],
  cursor: ReplayCursor | null,
  onMove: (next: ReplayCursor) => void,
) {
  useEffect(() => {
    if (lines.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isNavIgnored(e)) return;
      const action = navActionOf(e.key);
      if (action === null) return;
      // ページのスクロールを起こさない
      e.preventDefault();
      const next = stepCursor(lines, cursor, action);
      if (next) onMove(next);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lines, cursor, onMove]);
}

/**
 * 再生できる手順の一覧。🔒 **棋譜側の候補手と同じ外枠（`PvLine`）で描く**——再生している手順は左に primary の線、
 * ほかはグレーの線を引く。🔒 **畳まない**（叩いても高さが変わらない）。どこを叩いてもその手順の再生に切り替わる（prd/13 §7.9）
 */
export function ReplayLines({
  lines,
  cursor,
  onSelect,
}: {
  lines: readonly ReplayLine[];
  cursor: ReplayCursor | null;
  onSelect: (index: number) => void;
}) {
  return (
    // 🔒 no-tap-select: 送りの行を連打したときに、iOS のダブルタップの文字選択がこの一覧に掛からないように
    <div className="flex flex-col gap-2 no-tap-select">
      {lines.map((line, index) => {
        const selected = cursor?.line === index;
        const texts = lineTexts(line);
        return (
          <PvLine
            key={line.label}
            className="text-sm"
            active={selected}
            selectable
            onSummaryClick={() => onSelect(index)}
            collapse="never"
            // 🔒 1 手目（正解手・答えた手）は名前と一緒にバッジに入れる（「あなたの解答 △5五銀(64)」）。
            //    再生位置が 1 手目ならバッジの中の手を太字にする（`PvMoves` と同じ規則）
            firstInSummary
            summary={
              <span className={clsx('badge badge-sm h-auto gap-1 whitespace-nowrap', selected ? 'badge-primary' : 'badge-ghost')}>
                {line.label}
                {selected && cursor.position === 1 ? <strong>{texts[0]}</strong> : <span>{texts[0]}</span>}
              </span>
            }
            texts={texts}
            position={selected ? cursor.position : 0}
          />
        );
      })}
    </div>
  );
}
