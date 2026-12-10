import type { ReactNode } from 'react';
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
import type { NavAction } from '../lib/keyboardNav';
import { lineTexts, type ReplayCursor, type ReplayLine } from '../lib/drillReplay';
import { EvaluateButton } from './BoardControls';
import type { StudyControls } from './StudyBoard';

/*
  出題の手順の再生（prd/13 §7.9）。盤の下の送りの行と、手順 1 本の表示。
  🔒 **棋譜再生画面と同じ感覚にする**——キーの判定は `lib/keyboardNav.ts`、手順の外枠と太字の規則は `CandidateLine.tsx` の `PvLine`、
  ボタンの寸法は `lib/touchTargets.ts` を棋譜側と共用する。状態（どの手順の何手目）は `DrillRunner` が持つ。
  ⚠ 送りの行そのものは `BoardControls` と別にしている——あちらは検討の undo / redo・スライダー・反転・評価と一体で、
  出題の再生には要らない
*/

/** 送りの行が使う手送りの口（検討盤の `StudyControls`、または出題の解く前に `DrillRunner` が作るもの） */
export type ReplayNav = Pick<StudyControls, 'studying' | 'nav' | 'canNav'>;

/**
 * 盤の下の送りの行（≪ ◀ n/N ▶ ≫）。再生に入っていなければ位置を `–` にする。
 *
 * 🔒 **ボタンの意味は `navigation`（`routeNav`）が決める**——キーと同じ振り分けで、成 / 不成の選択待ちなら取り消し、
 * 検討中は検討の起点・undo・redo・最後へ（位置は「検討」）、それ以外は手順の再生（決定・2026-12-10）。
 * 解答後は盤が検討盤になる（prd/13 §7.12）ので `study` を渡し、行の右端に「評価する」を常に置く
 */
export function ReplayControls({
  lines,
  cursor,
  navigation,
  study,
}: {
  lines: readonly ReplayLine[];
  cursor: ReplayCursor | null;
  navigation: ReplayNav;
  /** 解答後の検討の操作（解く前・詰将棋の途中の間違いの再生では渡さない） */
  study?: StudyControls;
}) {
  const { displaySize } = useDisplaySize();
  const btn = controlButtonsOf(displaySize.controlSize);
  const length = lines[cursor?.line ?? 0]?.moves.length ?? 0;
  const studying = navigation.studying;
  const studyTitles: Record<NavAction, string> = {
    first: '検討の最初へ (Home)',
    back: '検討を1手戻す (←)',
    forward: '戻したのをやり直す (→)',
    last: '検討の最後へ (End)',
  };
  const button = (action: NavAction, className: string, title: string, label: string, icon: ReactNode) => (
    <button
      type="button"
      className={clsx(className, 'btn-outline')}
      onClick={() => navigation.nav(action)}
      disabled={!navigation.canNav(action)}
      title={studying ? studyTitles[action] : title}
      aria-label={studying ? studyTitles[action].replace(/ \(.*\)$/, '') : label}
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
