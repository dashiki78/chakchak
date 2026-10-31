import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AcquireLeaseRequest,
  CreateLayerRequest,
  InkOperationsRequest,
  ReleaseLeaseRequest,
  type AcquireLeaseResponse,
  type InkLayerDto,
  type InkLayerKind,
  type InkOperationsAck,
  type InkSnapshotResponse,
} from '@chakchak/contracts';
import { isInkWritable } from '@chakchak/domain';
import { tenantOf } from '../auth/principal.js';
import { withTenantTx } from '../db/tenant.js';
import { errors } from '../errors.js';
import {
  answerDocWritable,
  applyInkOperations,
  assertCanRead,
  assertCanWriteLayer,
  ensureTeacherLayer,
  loadDoc,
} from '../ink/apply.js';
import { acquireLease, isLeaseActive, leaseDto, loadLease, releaseLease } from '../ink/lease.js';
import { loadOps } from '../ink/ops.js';

const docParam = z.object({ documentId: z.uuid() });
const snapshotQuery = z.object({ afterSeq: z.coerce.number().int().nonnegative().default(0) });

export async function inkRoutes(app: FastifyInstance): Promise<void> {
  /**
   * 06 §4와 같은 payload의 HTTP 전송. 영속 후 ACK. operationId 중복은 건너뛰고 duplicates로 알린다.
   * 커밋 뒤 같은 문서의 실시간 구독자에게 방송한다(M4).
   */
  app.post('/api/v1/ink/:documentId/operations', async (req) => {
    const p = req.principal;
    if (!p || p.kind === 'DEVICE') throw errors.unauthenticated();
    const { documentId } = docParam.parse(req.params);
    const body = InkOperationsRequest.parse(req.body);
    const result = await withTenantTx(app.pool, tenantOf(p), (c) =>
      applyInkOperations(c, p, documentId, body),
    );
    app.realtime.afterInkCommit(p, documentId, body, result, null);
    const ack: InkOperationsAck = result.ack;
    return ack;
  });

  app.get('/api/v1/ink/:documentId/snapshot', async (req) => {
    const p = req.principal;
    if (!p || p.kind === 'DEVICE') throw errors.unauthenticated();
    const { documentId } = docParam.parse(req.params);
    const { afterSeq } = snapshotQuery.parse(req.query);
    return withTenantTx(app.pool, tenantOf(p), async (c): Promise<InkSnapshotResponse> => {
      const doc = await loadDoc(c, documentId);
      if (!doc) throw errors.notFound('필기 문서를 찾을 수 없습니다.');
      const ctx = await assertCanRead(c, p, doc);
      const layers = await c.query<{
        id: string;
        layer_kind: InkLayerKind;
        owner_membership_id: string | null;
        owner_student_id: string | null;
        owner_name: string | null;
      }>(
        `SELECT l.id, l.layer_kind, l.owner_membership_id, l.owner_student_id, u.display_name AS owner_name
           FROM ink_layers l
           LEFT JOIN memberships m ON m.id = l.owner_membership_id
           LEFT JOIN users u ON u.id = m.user_id
          WHERE l.document_id = $1 ORDER BY l.created_at`,
        [documentId],
      );
      let writable = false;
      let writableLayerId: string | null = null;
      if (doc.purpose === 'ANSWER') {
        writable = p.kind === 'MEMBER' && (await answerDocWritable(c, documentId));
        writableLayerId = layers.rows.find((x) => x.layer_kind === 'ANSWER')?.id ?? null;
      } else if (p.kind === 'STUDENT') {
        writable = !!ctx && ctx.is_current && isInkWritable(ctx.status);
        writableLayerId =
          layers.rows.find((x) => x.layer_kind === 'STUDENT' && x.owner_student_id === p.studentId)
            ?.id ?? null;
      } else {
        writable = true; // 교사 첨삭 레이어 (없으면 POST /layers로 만든다)
        writableLayerId =
          layers.rows.find(
            (x) => x.layer_kind === 'TEACHER' && x.owner_membership_id === p.membershipId,
          )?.id ?? null;
      }
      const leaseRow = writableLayerId ? await loadLease(c, documentId, writableLayerId) : null;
      const dto: InkSnapshotResponse = {
        documentId,
        purpose: doc.purpose,
        logicalWidth: doc.logical_width,
        logicalHeight: doc.logical_height,
        backgroundAssetId: doc.background_asset_id,
        latestSeq: Number(doc.latest_seq),
        writable,
        writableLayerId,
        lease: leaseRow && isLeaseActive(leaseRow) ? leaseDto(leaseRow, p) : null,
        layers: layers.rows.map((x): InkLayerDto => ({
          id: x.id,
          kind: x.layer_kind,
          ownerName: x.layer_kind === 'TEACHER' ? x.owner_name : null,
        })),
        operations: await loadOps(c, documentId, { afterSeq }),
      };
      return dto;
    });
  });

  /**
   * 교사 첨삭 레이어 (M4-3). ATTEMPT 문서에 교사 1명당 하나. 이미 있으면 200으로 그대로 돌려준다.
   * 학생은 만들 수 없다. 레이어가 생겨도 학생 화면은 획이 올 때 layerId로 구분하므로 별도 알림이 없다.
   */
  app.post('/api/v1/ink/:documentId/layers', async (req, reply) => {
    const p = req.principal;
    if (!p || p.kind !== 'MEMBER') throw errors.unauthenticated('교사 로그인이 필요합니다.');
    const { documentId } = docParam.parse(req.params);
    CreateLayerRequest.parse(req.body ?? {});
    const r = await withTenantTx(app.pool, tenantOf(p), async (c) => {
      const doc = await loadDoc(c, documentId, true);
      if (!doc) throw errors.notFound('필기 문서를 찾을 수 없습니다.');
      await assertCanRead(c, p, doc);
      return ensureTeacherLayer(c, p, doc);
    });
    const body: { layer: InkLayerDto; created: boolean } = {
      layer: { id: r.layer.id, kind: r.layer.layer_kind, ownerName: p.displayName },
      created: r.created,
    };
    return reply.status(r.created ? 201 : 200).send(body);
  });

  /**
   * 작성 lease 얻기/인계 (INK-06). 쓰기 권한이 있어야 한다. 다른 기기의 유효한 lease가 있고 takeover가 아니면 409.
   * 보유자가 바뀌면 문서 구독자에게 ink.lease_changed를 보내 이전 기기가 읽기 전용으로 바뀐다.
   */
  app.post('/api/v1/ink/:documentId/lease', async (req) => {
    const p = req.principal;
    if (!p || p.kind === 'DEVICE') throw errors.unauthenticated();
    const { documentId } = docParam.parse(req.params);
    const body = AcquireLeaseRequest.parse(req.body);
    const r = await withTenantTx(app.pool, tenantOf(p), async (c) => {
      await assertCanWriteLayer(c, p, documentId, body.layerId);
      return acquireLease(c, p, documentId, body.layerId, { takeover: body.takeover });
    });
    if (r.changed) app.realtime.publishLease(documentId, r.row);
    const res: AcquireLeaseResponse = {
      lease: leaseDto(r.row, p),
      tookOver: r.tookOver,
      previousHolderLabel: r.previousHolderLabel,
    };
    return res;
  });

  /** 자기 lease 놓기 (화면을 떠날 때). 다른 기기의 lease는 건드리지 않는다. */
  app.post('/api/v1/ink/:documentId/lease/release', async (req) => {
    const p = req.principal;
    if (!p || p.kind === 'DEVICE') throw errors.unauthenticated();
    const { documentId } = docParam.parse(req.params);
    const body = ReleaseLeaseRequest.parse(req.body);
    const released = await withTenantTx(app.pool, tenantOf(p), (c) =>
      releaseLease(c, p, documentId, body.layerId),
    );
    return { released };
  });
}
