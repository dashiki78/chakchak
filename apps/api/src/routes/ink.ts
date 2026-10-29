import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  InkOperationsRequest,
  type InkLayerKind,
  type InkOperationsAck,
  type InkSnapshotResponse,
} from '@chakchak/contracts';
import { isInkWritable } from '@chakchak/domain';
import { tenantOf } from '../auth/principal.js';
import { withTenantTx } from '../db/tenant.js';
import { errors } from '../errors.js';
import { answerDocWritable, applyInkOperations, assertCanRead, loadDoc } from '../ink/apply.js';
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
      const layers = await c.query<{ id: string; layer_kind: InkLayerKind }>(
        `SELECT id, layer_kind FROM ink_layers WHERE document_id = $1 ORDER BY created_at`,
        [documentId],
      );
      let writable = false;
      if (doc.purpose === 'ANSWER')
        writable = p.kind === 'MEMBER' && (await answerDocWritable(c, documentId));
      else if (p.kind === 'STUDENT')
        writable = !!ctx && ctx.is_current && isInkWritable(ctx.status);
      else writable = true; // 교사 첨삭 레이어
      return {
        documentId,
        purpose: doc.purpose,
        logicalWidth: doc.logical_width,
        logicalHeight: doc.logical_height,
        backgroundAssetId: doc.background_asset_id,
        latestSeq: Number(doc.latest_seq),
        writable,
        layers: layers.rows.map((x) => ({ id: x.id, kind: x.layer_kind })),
        operations: await loadOps(c, documentId, { afterSeq }),
      };
    });
  });
}
