import { useEffect } from 'react';
import { isNavIgnored, navActionOf } from './keyboardNav';
import type { NavInput } from './boardNav';

/**
 * ← → Home End と Escape を、盤の手送りの入力（`NavInput`）として受ける window のリスナ。
 * 検討盤（`StudyBoard`）と出題の解く前（`DrillRunner`）が使う。どちらも振り分けは `routeNav` を通る（`lib/boardNav.ts`）。
 *
 * `onInput` は、その入力で何かが起きたかを返す。← → Home End は、何も起きなくてもページのスクロールを起こさない。
 * Escape は何かが起きたときだけ既定の動作を止める。
 * ⚠ 入力欄（スライダー・メモ等）にフォーカスがある間と修飾キー併用時はブラウザ既定に譲る（`isNavIgnored`）。
 */
export function useNavKeys(active: boolean, onInput: (input: NavInput) => boolean) {
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isNavIgnored(e)) return;
      const input: NavInput | null = e.key === 'Escape' ? 'escape' : navActionOf(e.key);
      if (input === null) return;
      const handled = onInput(input);
      if (handled || input !== 'escape') e.preventDefault();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, onInput]);
}
