import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Request, Response } from 'express';
import { ContentSyncController } from '../controllers/contentSyncController.js';

describe('Endpoint de push da outbox', () => {
  it('deriva o proprietário do JWT e encaminha apenas o payload validado pelo serviço', async () => {
    const authenticatedUserId = crypto.randomUUID();
    const body = { operations: [{ operation: 'COMPLETE_SESSION', idempotencyKey: crypto.randomUUID(), sessionId: crypto.randomUUID() }] };
    let receivedUserId = '';
    let receivedBody: unknown;
    const quizService = {
      push: async (userId: string, payload: unknown) => {
        receivedUserId = userId;
        receivedBody = payload;
        return [{ idempotencyKey: body.operations[0].idempotencyKey, status: 'SYNCED', result: {}, error: null }];
      }
    };
    const controller = new ContentSyncController({} as never, quizService as never);
    let responseBody: unknown;
    let statusCode = 0;
    const req = { body, user: { id: authenticatedUserId } } as unknown as Request;
    const res = { status(status: number) { statusCode = status; return this; }, json(value: unknown) { responseBody = value; return this; } } as unknown as Response;
    await controller.push(req, res, error => { throw error; });
    assert.equal(receivedUserId, authenticatedUserId);
    assert.equal(receivedBody, body);
    assert.equal(statusCode, 200);
    assert.deepEqual(responseBody, { results: [{ idempotencyKey: body.operations[0].idempotencyKey, status: 'SYNCED', result: {}, error: null }] });
  });
});
