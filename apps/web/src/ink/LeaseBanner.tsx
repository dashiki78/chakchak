import type { LeaseBlock } from './useInkDocument';

/**
 * 작성 lease 충돌 안내 (INK-06). 다른 기기가 같은 레이어를 쓰고 있으면 이 기기는 읽기 전용이고,
 * ‘이 기기에서 이어 쓰기’를 눌러 명시적으로 인계받는다. 미전송 획은 버리지 않고 인계 뒤 보낸다.
 */
export function LeaseBanner({
  block,
  pendingCount,
  onTakeover,
  busy,
}: {
  block: LeaseBlock | null;
  pendingCount: number;
  onTakeover: () => void;
  busy?: boolean;
}) {
  if (!block) return null;
  return (
    <div className="lease-bar" role="status" data-lease="blocked">
      <span>
        {block.lostToOther
          ? `다른 기기(${block.holderLabel})로 인계되어 이 기기는 읽기 전용입니다.`
          : `다른 기기(${block.holderLabel})에서 작성 중입니다. 이 기기는 읽기 전용입니다.`}
        {pendingCount > 0 && (
          <strong className="warn-text">
            {' '}
            보내지 못한 획 {pendingCount}개가 이 기기에 남아 있어요.
          </strong>
        )}
      </span>
      <button className="small-cmd primary" disabled={busy} onClick={onTakeover}>
        이 기기에서 이어 쓰기
      </button>
    </div>
  );
}
