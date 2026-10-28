/** 02 §1의 동기화 축. 서버 ACK 전에는 '서버 저장됨'을 표시하지 않는다. 색과 함께 글자·아이콘을 쓴다. */
export type SaveState = 'LOCAL_ONLY' | 'SYNCING' | 'SERVER_SAVED' | 'ERROR' | 'OFFLINE';

const LABEL: Record<SaveState, { icon: string; text: string }> = {
  LOCAL_ONLY: { icon: '◔', text: '로컬 임시 저장' },
  SYNCING: { icon: '↻', text: '동기화 중' },
  SERVER_SAVED: { icon: '✓', text: '서버 저장됨' },
  ERROR: { icon: '!', text: '저장 실패' },
  OFFLINE: { icon: '⚠', text: '연결 끊김' },
};

export function SaveStatus({ state, detail }: { state: SaveState; detail?: string | undefined }) {
  const l = LABEL[state];
  return (
    <span
      className="save-status"
      data-state={state}
      role="status"
      aria-live="polite"
      title={detail}
    >
      <span className="dot" aria-hidden="true" />
      <span aria-hidden="true">{l.icon}</span>
      <span>{l.text}</span>
    </span>
  );
}
