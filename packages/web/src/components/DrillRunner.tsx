import { useEffect, useRef, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { parseSfen, type HandPieceKind, type SquareRef } from 'shared';
import { client } from '../lib/honoClient';
import { callApi } from '../lib/callApi';
import { BoardWithHands, handSidesOf, pickerOf } from './BoardGrid';
import {
  currentState,
  isChoosingPromotion,
  selectionDestinations,
} from '../lib/study';
import { useDrillScoring } from '../lib/drillScoring';
import { BrowserAnalysisNotice, DrillEngineConsent } from './BrowserAnalysis';
import { lineAfterUndoTurn, missText } from '../lib/drillAnswer';
import {
  refParam,
  requestAnswer,
  requestGiveUp,
  type Drill,
  type Reveal,
  type SolveData,
} from '../lib/drillApi';
import { useBrowserAnalysisState } from '../lib/browserAnalysis/store';
import { requestDrillEngine } from '../lib/browserAnalysis/drillEngine';
import { useAnalysisAssignee } from '../lib/useMe';
import { entrySearch, listSearch, type DrillsSearch } from '../lib/drillSearch';
import { drillRound } from '../lib/drillRound';
import { RoundBar } from './DrillRoundBar';
import { refreshDaily } from '../lib/drillDaily';
import { Result, type Shown } from './DrillResult';
import { ReplayControls, ReplayLines, type ReplayNav } from './DrillReplay';
import {
  createFlow,
  pendingMove,
  stepFlow,
  type DrillFlow,
  type FlowEffect,
  type FlowEvent,
  type FlowSetup,
} from '../lib/drillFlow';
import {
  createShell,
  NO_KEYS,
  shellCanNav,
  SOLVE_POLICY,
  stepShell,
  type ShellContext,
  type ShellEvent,
} from '../lib/boardShell';
import { useNavKeys } from '../lib/useNavKeys';
import {
  cursorState,
  initialCursor,
  revealLines,
  selectLine,
  canStep,
  stepCursor,
  type ReplayCursor,
  type ReplayLine,
} from '../lib/drillReplay';
import { moveDestination } from '../lib/usi';
import { StudyBoard, type BaseNav } from './StudyBoard';
import type { NavAction } from '../lib/keyboardNav';
import { useThresholds } from '../lib/thresholds';

/*
  出題の解く画面（prd/13 §7.1・§7.6）。`routes/drills.tsx` から切り出した。
  盤の操作（`lib/study.ts` の「ルールどおり」のモード）と、判定の結果に応じた盤・表示の進め方を持つ。
  解答の通信は `lib/drillApi.ts`、解答後の表示は `DrillResult.tsx`。
*/

export function DrillRunner({
  initial,
  search,
}: {
  initial: SolveData;
  search: DrillsSearch;
}) {
  const { scoring } = useDrillScoring();
  /**
   * 悪手判定の閾値（設定ページ。prd/05 §2.5）。解答後の検討盤の直前の手の採点に使う——棋譜詳細の検討盤と同じ基準にする（prd/13 §7.12）。
   * ⚠ 出題の抽出（server の `DRILL_BLUNDER_CP`）・採点の許容差（`scoring`）とは別のつまみ（prd/13 §8）
   */
  const { thresholds } = useThresholds();
  const assignee = useAnalysisAssignee();
  const enginePhase = useBrowserAnalysisState().phase;
  const engineLoading = enginePhase === 'loading';
  const navigate = useNavigate({ from: '/drills' });
  /** 入ってきた入口。一覧から名指しで開いた問題は null（大きいボタンが「一覧に戻る」になる。prd/13 §7.6） */
  const mode = search.mode ?? null;

  // 読み込むたびに `key` で作り直す（呼び出し側）ので、ここで差し替えることはない（state に持たない）
  const drill: Drill | null = initial.drill;
  /** 出題ごとに変わらないもの（出題局面・種類） */
  const setup: FlowSetup | null = setupOf(drill);
  /**
   * 解く画面の流れ（`lib/drillFlow.ts`）: 確定した手順・盤・判定中・不正解の案内・記録・答えを見る・エンジン待ち。
   * 🔒 **状態遷移は `stepFlow` だけが決める**。ここは依頼（判定・答えを見る・記録・手順の再生）を実行して結果を戻す。
   * 判定の結果は非同期に戻るので、最新の流れは ref でも持つ（`dispatch` は ref から進める）
   */
  const [flow, setFlow] = useState<DrillFlow | null>(() =>
    setup ? createFlow(setup, initial.error) : null,
  );
  const flowRef = useRef(flow);
  const line = flow?.line ?? [];
  const session = flow?.session ?? null;
  const reveal = flow?.reveal ?? null;
  const judging = flow?.judging ?? false;
  const miss = flow?.miss ?? null;
  const confirmGiveUp = flow?.confirmGiveUp ?? false;
  const ungradableAt = flow?.ungradableAt ?? null;
  const error = flow ? flow.error : initial.error;

  /**
   * この画面の通信・判定の取り下げ。🔴 **画面を離れたら（ホーム・戻る・元の対局・次の問題）進行中の判定を打ち切る**——
   * 判定はポーリングやこのブラウザでの読みを含んで最長 240 秒ほど走る。離れた後に古い応答が届くと、ホームの loader が
   * 終えた「この回」を `drillRound.record` が 1 問だけの回として作り直す（保守性レビュー）。
   * ⚠ 作るのは effect の中（StrictMode の dev は mount → 後片付け → mount と回るので、初期値で作ると 2 回目が中断済みになる）
   */
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    abortRef.current = controller;
    return () => controller.abort();
  }, []);
  /** 今の取り下げの合図。操作は mount の後にしか起きないので、effect が作った後に読む */
  function screenSignal(): AbortSignal {
    return abortRef.current!.signal;
  }

  /**
   * 解いた後の大きいボタン。🔒 **次の問題も loader に選ばせる**（prd/13 §7.8）——問題の指定を落として replace で
   * 移ると、loader が入口の次の 1 問を選んで URL に載せ直す（履歴は積まない）。**取得は loader が持つ**
   */
  function onNext() {
    // 入口「この対局」なら同じ棋譜のまま（prd/13 §7.10）
    const next = entrySearch(search);
    if (next) navigate({ search: next, replace: true });
    else navigate({ search: listSearch(search) });
  }

  /** 記録した解答を「この回」に数える（記録は 1 問 1 回。練習は数えない。prd/13 §7.6） */
  function noteRecorded(verdict: Reveal['verdict']) {
    drillRound.record(verdict);
    // 上部の「今日 N 問正解」を引き直す（prd/13 §7.11。数えるのは server）
    void refreshDaily();
  }

  const base = drill ? parseSfen(drill.sfen) : null;
  const state = session ? currentState(session) : base;
  // ⚠ **解いている側を下に置く**（自分の手番の局面しか出題されない。prd/13 §4.1）
  const flipped = base?.sideToMove === 'gote';
  const bottomSide = handSidesOf(flipped).bottom;
  /**
   * 確定前の 1 手（盤で動かしたが、まだ判定が済んでいない手）。判定中・成 / 不成を選んでいる間と、
   * エンジンの準備を待つ間（`ungradableAt`）にだけある
   */
  const pending = flow ? pendingMove(flow) : null;
  /**
   * 任意成りの手を指して、盤の上で成 / 不成を選んでいる（prd/13 §7.1・2026-10-29）。
   * 選択待ちはセッションが持つ（`lib/study.ts` の `resolvePromotion`。検討盤と同じ口）
   */
  const choosing = session !== null && isChoosingPromotion(session);

  /**
   * 再生できる手順（prd/13 §7.9）。解答後は正解手順と咎め筋、詰将棋で間違えた直後はその咎め筋
   */
  const lines: ReplayLine[] =
    reveal && drill && base
      ? revealLines({
          kind: drill.kind,
          base,
          played: reveal.played,
          answerMove: reveal.answerMove,
          answerPv: reveal.answerPv,
          refutation: reveal.refutation,
        })
      : miss?.line && !judging
        ? [miss.line]
        : [];
  /** 手順の持ち主（解答後の表示か、間違えた手の案内）。持ち主が替わったら再生の位置は捨てる */
  const replayOwner: object | null = reveal ?? (lines.length > 0 ? miss : null);
  const [replay, setReplay] = useState<{
    of: object;
    cursor: ReplayCursor;
  } | null>(null);
  /** 再生の位置。null は再生に入っていない（盤は解いている局面・答えた局面のまま） */
  const cursor: ReplayCursor | null =
    replayOwner === null
      ? null
      : replay?.of === replayOwner
        ? replay.cursor
        : initialCursor(lines, reveal ? reveal.played : []);
  function moveReplay(next: ReplayCursor) {
    if (replayOwner) setReplay({ of: replayOwner, cursor: next });
  }
  /** 手順の再生を 1 回送る */
  const replayGo = (action: NavAction) => {
    const next = stepCursor(lines, cursor, action);
    if (next) moveReplay(next);
  };
  /** 解答後、検討していないときの手送り（手順の再生。ボタンとキーは検討盤（`StudyBoard`）が `routeNav` で振り分ける。prd/13 §7.12） */
  const replayNav: BaseNav = {
    can: (action) => canStep(lines, cursor, action),
    go: (action) => replayGo(action),
  };
  /**
   * 解く画面を 1 つ進める。依頼を実行し、何かが起きたかを返す。
   * 盤は盤の殻（`lib/boardShell.ts` の `SOLVE_POLICY`）を検討盤と共用する——違いは方針だけ（ルールどおりに指し、指し終えたら
   * 判定を頼む。手順は持たず、◀ ▶ は不正解の後の手順の再生）。成 / 不成の選択待ちの振り替えも殻が持つ（決定・2026-12-10）
   */
  function dispatch(ev: FlowEvent): boolean {
    const current = flowRef.current;
    if (!current || !setup) return false;
    const step = stepFlow(current, ev, setup, {
      baseCan: (action) => canStep(lines, cursor, action),
    });
    flowRef.current = step.state;
    if (step.state !== current) setFlow(step.state);
    for (const effect of step.effects) runEffect(effect);
    return step.state !== current || step.effects.length > 0;
  }
  function runEffect(effect: FlowEffect) {
    switch (effect.k) {
      case 'answer':
        void answer(effect);
        return;
      case 'giveUp':
        void giveUp(effect);
        return;
      case 'record':
        noteRecorded(effect.verdict);
        return;
      case 'replay':
        replayGo(effect.action);
        return;
    }
  }
  const board = (ev: ShellEvent) => dispatch({ k: 'board', ev });
  const drillNav: ReplayNav = {
    studying: false,
    canNav: (action) =>
      session !== null &&
      shellCanNav(
        createShell(session, NO_KEYS),
        SOLVE_POLICY,
        { baseCan: (a) => canStep(lines, cursor, a) },
        action,
      ),
    nav: (action) => board({ k: 'nav', input: action, via: 'button' }),
  };
  // 解答後のキーは検討盤（`StudyBoard`）が 1 本で受ける
  useNavKeys(!reveal && (lines.length > 0 || choosing), (input) =>
    board({ k: 'nav', input, via: 'key' }),
  );
  /**
   * 解答後に手順を叩いた回数。🔒 **手順を叩いたら検討を捨ててその手順の再生へ戻る**（prd/13 §7.12）——
   * いま再生している手順を叩いても位置は変わらないので、これを検討盤の `discardKey` に渡して作り直させる（検討中でも捨てる）
   */
  const [studyEpoch, setStudyEpoch] = useState(0);
  function selectRevealLine(index: number) {
    const next = selectLine(lines, cursor, index);
    if (next) moveReplay(next);
    setStudyEpoch((n) => n + 1);
  }
  /**
   * 間違えた手の咎め筋を、解いている局面から離れて再生している。🔒 **盤を叩いたら解いている局面へ戻す**
   * （その叩きでは駒を選ばない。prd/13 §7.9）
   */
  const replayingAway =
    !reveal && cursor !== null && cursor.position !== lines[cursor.line]?.start;
  const replayed =
    cursor && (reveal || replayingAway) ? cursorState(lines, cursor) : null;
  function backToSolving() {
    if (cursor)
      moveReplay({ line: cursor.line, position: lines[cursor.line].start });
  }

  /**
   * 盤を叩く。🔒 **盤操作は「ルールどおり」のモード**（`lib/study.ts`）——手番側の駒だけ選べ、
   * 行き先は駒の動き方の中だけ（レビュー `OCL-1A2B07B9`。server の `validateMoveOnPosition` は
   * 駒の動き方を見ないので、塗るだけだと歩を横に動かす手がエンジンまで届く）。
   * 盤の駒を選択中に駒台を叩いても駒台へは移らず、持ち駒の選択に切り替わる（prd/13 §7.1）。
   * ⚠ 検討盤は自由編集のまま——**出題だけの規則**。
   *
   * 🔒 **指したら確定のボタンを待たずに判定する**（prd/13 §7.1・2026-10-29。旧仕様の「この手で答える」は廃止）。
   * 任意成りだけ盤の上で成 / 不成を選ばせ、成らなければいけない手は黙って成らせる（`resolvePromotion`）。
   */
  function onSquare(square: SquareRef) {
    board({ k: 'square', square });
  }

  function onHand(kind: HandPieceKind) {
    if (session)
      board({ k: 'hand', side: currentState(session).sideToMove, kind });
  }

  /** 盤の上の成 / 不成を選んだ（選び終えたら判定を頼む） */
  function choose(promote: boolean) {
    board({ k: 'choose', promote });
  }

  /** 選択肢の外を叩いた。**その手を取り消す**（指す前の局面へ。選択も解く） */
  function cancelChoice() {
    board({ k: 'cancelChoice' });
  }

  /** 最初から（出題局面へ）。解答後も押せる——以後は練習（記録しない） */
  function restart() {
    dispatch({ k: 'restart' });
  }

  /** 答えを見る（諦め）の通信。記録は不正解（記録済みなら練習）。確定した手順だけ送る */
  async function giveUp(effect: Extract<FlowEffect, { k: 'giveUp' }>) {
    if (!drill) return;
    const step = await requestGiveUp(
      drill,
      effect.line,
      effect.practice,
      screenSignal(),
    );
    // 画面を離れた。状態も「この回」の記録も触らない
    if (step.kind === 'aborted') return;
    dispatch({ k: 'gaveUp', outcome: step });
  }

  /** 判定の通信 */
  async function answer(effect: Extract<FlowEffect, { k: 'answer' }>) {
    if (!drill) return;
    // 🔒 初めて詰将棋の 1 手を指したら、判定のためのエンジンを用意する（同意の前なら同意を求める。prd/13 §5.5）
    if (effect.prepareEngine) requestDrillEngine();
    const outcome = await requestAnswer(
      drill,
      {
        line: effect.line,
        ...scoring,
        ...(effect.practice ? { practice: true } : {}),
      },
      assignee,
      screenSignal(),
    );
    // 画面を離れた。状態も「この回」の記録（`noteRecorded`）も触らない
    if (outcome.kind === 'aborted') return;
    dispatch({ k: 'answered', move: effect.move, outcome });
  }

  // エンジンの同意・ダウンロード・やり直しが済んだら、盤に残した手で判定し直す（prd/13 §7.1・2026-10-29。`stepFlow` の `engine`）
  useEffect(() => {
    if (ungradableAt !== null) dispatch({ k: 'engine', phase: enginePhase });
  }, [ungradableAt, enginePhase, pending, judging]);

  /**
   * 自明だった（除外）。🔴 **応答を確かめてから次へ移る**（一覧の「除外を取り消す」と同じ形）——失敗を黙って飲んで
   * 次の問題へ進むと、除外できていないのに除外したと読める。失敗したらその場に留まってエラーを出す
   */
  async function exclude() {
    if (!drill) return;
    const signal = screenSignal();
    dispatch({ k: 'error', text: null });
    const result = await callApi(
      client.api.drills[':kifuNo'][':moveNumber'][':kind'].exclude.$post({
        param: refParam(drill),
      }),
      {
        fallback: (status) =>
          `自明だった問題として記録できませんでした (${status})`,
      },
    );
    // 待っている間に画面を離れた。離れた先から勝手に移らない
    if (signal.aborted) return;
    if (!result.ok) {
      dispatch({ k: 'error', text: result.error });
      return;
    }
    onNext();
  }

  if (error && !drill) {
    return (
      <>
        <RoundBar />
        <p className="text-error p-2">{error}</p>
      </>
    );
  }
  if (!drill || !state) {
    return (
      <>
        <RoundBar />
        <p className="text-base-content/70 p-2">この問題を表示できません。</p>
      </>
    );
  }

  return (
    <div className="space-y-2">
      <RoundBar
        solve={{
          kifuNo: drill.kifuNo,
          moveNumber: drill.moveNumber,
          judging,
          onRestart: restart,
          onExclude: exclude,
        }}
      />
      <div className="flex items-center gap-2 flex-wrap">
        <h1 className="text-lg font-bold">
          {drill.kind === 'mate'
            ? '詰ませてください'
            : 'ここで何を指すべきでしたか'}
        </h1>
        {drill.kind === 'mate' && drill.matePlies !== null && (
          <span className="badge badge-ghost">{drill.matePlies}手で詰み</span>
        )}
        {drill.wrongBefore && !reveal && (
          <span className="badge badge-warning badge-outline">
            以前間違えた
          </span>
        )}
      </div>

      {reveal ? (
        /*
          解答後は盤が検討盤になる（prd/13 §7.12）。盤に出ている局面（再生中ならその手数）から自由に編集でき、
          「評価する」で読ませられる。起点は再生の位置で、送りの行は検討中だけ検討の操作に切り替わる（棋譜詳細と同じ）。
          🔒 盤の器は解く前と同じ（`boardLayout` を空に）——解いた瞬間に盤が動かないように
        */
        <StudyBoard
          baseState={replayed?.state ?? state!}
          baseKey={cursor ? `${cursor.line}:${cursor.position}` : '-'}
          discardKey={String(studyEpoch)}
          baseLastMoveTo={
            replayed?.lastMove ? moveDestination(replayed.lastMove) : null
          }
          flipped={flipped}
          baseNav={replayNav}
          resetLabel="手順に戻る"
          boardLayout={{}}
          thresholds={thresholds}
        >
          {(controls) => (
            <ReplayControls
              lines={lines}
              cursor={cursor}
              navigation={controls}
              study={controls}
            />
          )}
        </StudyBoard>
      ) : (
        <>
          {/*
            咎め筋の再生で解いている局面から離れている間は、盤・駒台（相手側・空の駒台も）のどこを叩いても解いている局面へ戻す。
            叩いた操作は盤に届けない（駒を選ばない。prd/13 §7.9）
          */}
          <div
            onClickCapture={
              replayingAway
                ? (e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    backToSolving();
                  }
                : undefined
            }
          >
            <BoardWithHands
              state={replayed?.state ?? state}
              flipped={flipped}
              lastMoveTo={
                replayed?.lastMove ? moveDestination(replayed.lastMove) : null
              }
              selection={replayed ? null : session?.selection}
              onSquareClick={onSquare}
              destinations={replayed ? null : selectionDestinations(session)}
              promotionChoice={
                replayed ? null : pickerOf(session, choose, cancelChoice)
              }
              // 叩けるのは解いている側（下）の駒台だけ。相手の駒台は表示専用
              onHandPieceClick={(side) =>
                side === bottomSide && !judging ? onHand : undefined
              }
            />
          </div>

          {/* 手順の再生の送り（棋譜再生画面の ≪ ◀ ▶ ≫ と同じ並び。prd/13 §7.9） */}
          {lines.length > 0 && (
            <ReplayControls
              lines={lines}
              cursor={cursor}
              navigation={drillNav}
            />
          )}
        </>
      )}

      {error && <p className="text-error text-sm">{error}</p>}
      {/*
        このブラウザで読むときの案内（初回のダウンロードの進捗・同意のボタン・止まったときのやり直し）。
        サーバーで解析する利用者では何も出ない
      */}
      {assignee === 'browser' ? (
        (judging || ungradableAt !== null) && <BrowserAnalysisNotice />
      ) : (
        // サーバーで解析する利用者: 詰将棋の判定のための同意と、エンジンの準備の進捗だけ（解析の案内は出さない）
        <>
          <DrillEngineConsent />
          {judging && engineLoading && <BrowserAnalysisNotice />}
        </>
      )}

      {judging && (
        <p className="text-sm text-base-content/70">
          <span className="loading loading-spinner loading-xs align-middle mr-1" />
          判定しています
        </p>
      )}

      {miss && !reveal && !judging && (
        <div className="alert alert-warning py-2 text-sm flex flex-col items-start gap-1 no-tap-select">
          <span>{missText(miss.reason)}。その手を取り消しました</span>
          {miss.line && (
            <div className="w-full">
              <ReplayLines
                lines={[miss.line]}
                cursor={cursor}
                onSelect={(index) => {
                  const next = selectLine(lines, cursor, index);
                  if (next) moveReplay(next);
                }}
              />
            </div>
          )}
        </div>
      )}

      {!reveal && !judging && (
        // 盤から離して控えめに置く（prd/13 §7.1）
        <div className="flex items-center gap-2 flex-wrap pt-2 border-t border-base-300">
          {drill.kind === 'mate' && (
            <>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                disabled={lineAfterUndoTurn(line) === null}
                onClick={() => dispatch({ k: 'undoTurn' })}
              >
                1 手戻す
              </button>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                disabled={line.length === 0 && !pending}
                onClick={restart}
              >
                最初から
              </button>
            </>
          )}
          {!confirmGiveUp && (
            <button
              type="button"
              className="btn btn-xs btn-ghost ms-auto"
              // 成 / 不成の選択待ちなら、まずその手の取り消し（ほかの操作と同じ振り替え。決定・2026-12-10）
              onClick={() => dispatch({ k: 'giveUpAsk' })}
            >
              答えを見る
            </button>
          )}
          {confirmGiveUp && (
            // 確認の 2 ボタンだけを 1 行に並べる（スマホ幅で「やめる」が次の行に落ちないように）
            <div className="flex items-center gap-2 flex-nowrap w-full justify-end">
              <button
                type="button"
                className="btn btn-xs btn-outline btn-error"
                onClick={() => dispatch({ k: 'giveUp' })}
              >
                本当に答えを見る（不正解になります）
              </button>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                onClick={() => dispatch({ k: 'giveUpCancel' })}
              >
                やめる
              </button>
            </div>
          )}
        </div>
      )}

      {reveal && (
        <Result
          reveal={reveal}
          drill={drill}
          base={base!}
          lines={lines}
          cursor={cursor}
          onSelectLine={selectRevealLine}
          mode={mode}
          onNext={onNext}
        />
      )}
    </div>
  );
}

/** 出題ごとに変わらないもの。出題局面が読めなければ null（画面は「表示できません」） */
function setupOf(drill: Drill | null): FlowSetup | null {
  const start = drill ? parseSfen(drill.sfen) : null;
  return drill && start ? { start, kind: drill.kind } : null;
}
