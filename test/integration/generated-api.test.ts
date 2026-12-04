import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { ZodError } from 'zod';
import type { Emby } from '../../src/index';
import { loadFixture } from '../helpers/loadFixture';
import { type MockServer, startMockServer } from '../helpers/mockServer';
import { makeSdk } from '../helpers/sdkFactory';

type JsonBody = Record<string, unknown>;

describe('generated .api.* (openapi-driven, Zod-validated)', () => {
    let server: MockServer;
    let sdk: Emby;

    before(async () => {
        server = await startMockServer();
        sdk = makeSdk(server.baseUrl);
    });
    after(async () => {
        await server.close();
    });
    beforeEach(() => {
        server.reset();
    });

    describe('chatList', () => {
        test('GET /chats with query params', async () => {
            server.respondWith(loadFixture('chats/list/success'));
            await sdk.api.chatList({ query: { limit: 10, page: 2, type: 'private' } });
            assert.match(server.lastRequest!.path!, /^\/api\/v1\/chats\?/);
            assert.match(server.lastRequest!.path!, /limit=10/);
            assert.match(server.lastRequest!.path!, /page=2/);
            assert.match(server.lastRequest!.path!, /type=private/);
        });

        test('no input sends bare GET /chats', async () => {
            server.respondWith(loadFixture('chats/list/success'));
            await sdk.api.chatList();
            assert.match(server.lastRequest!.path!, /^\/api\/v1\/chats(\?|$)/);
            assert.equal(server.lastRequest!.method, 'GET');
        });

        test('Zod rejects type outside enum', async () => {
            await assert.rejects(
                sdk.api.chatList({ query: { type: 'invalid' as 'private' } }),
                (e) => e instanceof ZodError,
            );
        });

        test('Zod rejects limit below min (1)', async () => {
            // The spec dropped the upper bound (the backend silently clamps large
            // limits), so only the lower bound `minimum: 1` is enforced client-side.
            await assert.rejects(sdk.api.chatList({ query: { limit: 0 } }), (e) => e instanceof ZodError);
        });
    });

    describe('chatShow', () => {
        test('GET /chats/{chat_id} with path param', async () => {
            server.respondWith(loadFixture('chats/show/success'));
            await sdk.api.chatShow({ path: { chat_id: 'c1' } });
            assert.match(server.lastRequest!.path!, /^\/api\/v1\/chats\/c1/);
            assert.equal(server.lastRequest!.method, 'GET');
        });

        test('path params with spaces get encoded by requestApi encodeURI', async () => {
            server.respondWith(loadFixture('chats/show/success'));
            await sdk.api.chatShow({ path: { chat_id: 'c with space' } });
            assert.match(server.lastRequest!.path!, /chats\/c%20with%20space/);
        });
    });

    test('chatMessages sends both UTC boundaries unchanged to the specified chat', async () => {
        server.respondWith(loadFixture('chats/messages-list/empty'));
        const query = { created_from: '2024-02-29T23:59:59', created_to: '2024-03-01T00:00:00' };
        await sdk.api.chatMessages({ path: { chat_id: 'support-42' }, query: { ...query } });

        const request = server.lastRequest!;
        const url = new URL(request.path!, server.baseUrl);
        assert.equal(request.method, 'GET');
        assert.equal(url.pathname, '/api/v1/chats/support-42/messages');
        assert.deepEqual([...url.searchParams].sort(), Object.entries(query).sort());
    });

    describe('chatSendMessage', () => {
        test('POST /chats/{chat_id}/messages with body', async () => {
            server.respondWith(loadFixture('chats/send-message/success'));
            await sdk.api.chatSendMessage({
                path: { chat_id: 'c1' },
                body: {
                    user: { id: 'u1', name: 'Author' },
                    messages: [{ text: 'hello from .api' }],
                },
            });
            const req = server.lastRequest!;
            assert.equal(req.method, 'POST');
            assert.equal(req.path, '/api/v1/chats/c1/messages');
            const body = req.body as JsonBody;
            assert.deepEqual(body.messages, [{ text: 'hello from .api' }]);
        });

        test('Zod rejects message text exceeding 4096 chars', async () => {
            await assert.rejects(
                sdk.api.chatSendMessage({
                    path: { chat_id: 'c1' },
                    body: {
                        user: { id: 'u1', name: 'U' },
                        messages: [{ text: 'x'.repeat(5000) }],
                    },
                }),
                (e) => e instanceof ZodError,
            );
        });

        test('Zod rejects a message with neither text nor a file', async () => {
            // The item requires text OR voice_url OR attachment_id (anyOf); an
            // empty {} satisfies none of them.
            await assert.rejects(
                sdk.api.chatSendMessage({
                    path: { chat_id: 'c1' },
                    body: {
                        user: { id: 'u1', name: 'U' },
                        messages: [{} as { text: string }],
                    },
                }),
                (e) => e instanceof ZodError && /text \| voice_url \| attachment_id/.test(e.message),
            );
            assert.equal(server.requests.length, 0);
        });

        test('a voice-only message (no text) is accepted', async () => {
            server.respondWith({ status: 200, body: { status: true, message_ids: ['m1'] } });
            await sdk.api.chatSendMessage({
                path: { chat_id: 'c1' },
                body: {
                    user: { id: 'u1', name: 'U' },
                    messages: [{ voice_url: 'https://cdn.example.com/v.ogg' }],
                },
            });
            const body = server.lastRequest!.body as JsonBody;
            assert.deepEqual(body.messages, [{ voice_url: 'https://cdn.example.com/v.ogg' }]);
        });

        test('a message carrying only attachment_id is accepted', async () => {
            server.respondWith({ status: 200, body: { status: true, message_ids: ['m1'] } });
            await sdk.api.chatSendMessage({
                path: { chat_id: 'c1' },
                body: {
                    user: { id: 'u1', name: 'U' },
                    messages: [{ attachment_id: 'att-abc123' }],
                },
            });
            const body = server.lastRequest!.body as JsonBody;
            assert.deepEqual(body.messages, [{ attachment_id: 'att-abc123' }]);
        });

        test('the old voice_id field is dropped, so a message with only it is refused', async () => {
            // voice_id was replaced by attachment_id. Zod strips unknown keys, so a
            // caller still sending it gets a clear "needs text or a file" error
            // instead of a message that silently loses its voice.
            await assert.rejects(
                sdk.api.chatSendMessage({
                    path: { chat_id: 'c1' },
                    body: {
                        user: { id: 'u1', name: 'U' },
                        messages: [{ voice_id: 'f-abc123' } as unknown as { text: string }],
                    },
                }),
                (e) => e instanceof ZodError,
            );
            assert.equal(server.requests.length, 0);
        });

        test('voice_url and attachment_id together are not refused client-side', async () => {
            // The spec calls them mutually exclusive in prose only — there is no
            // schema rule any more, so the SDK sends both and the backend decides.
            server.respondWith({ status: 200, body: { status: true, message_ids: ['m1'] } });
            await sdk.api.chatSendMessage({
                path: { chat_id: 'c1' },
                body: {
                    user: { id: 'u1', name: 'U' },
                    messages: [{ voice_url: 'https://cdn.example.com/v.ogg', attachment_id: 'att-abc123' }],
                },
            });
            const body = server.lastRequest!.body as JsonBody;
            assert.deepEqual(body.messages, [
                { voice_url: 'https://cdn.example.com/v.ogg', attachment_id: 'att-abc123' },
            ]);
        });

        test('an empty attachment_id passes Zod — it has no minimum length', async () => {
            // The anyOf only checks the key is present, and the spec sets no
            // minLength, so '' reaches the backend. Pinned so a change is noticed.
            server.respondWith({ status: 200, body: { status: true, message_ids: ['m1'] } });
            await sdk.api.chatSendMessage({
                path: { chat_id: 'c1' },
                body: { user: { id: 'u1', name: 'U' }, messages: [{ attachment_id: '' }] },
            });
            const body = server.lastRequest!.body as JsonBody;
            assert.deepEqual(body.messages, [{ attachment_id: '' }]);
        });

        test('the file rules apply to every message of a batch, not just the first', async () => {
            await assert.rejects(
                sdk.api.chatSendMessage({
                    path: { chat_id: 'c1' },
                    body: {
                        user: { id: 'u1', name: 'U' },
                        messages: [{ text: 'fine' }, { attachment_id: 'f'.repeat(65) }],
                    },
                }),
                (e) => e instanceof ZodError,
            );
            assert.equal(server.requests.length, 0);
        });

        test('Zod rejects an attachment_id over 64 chars', async () => {
            await assert.rejects(
                sdk.api.chatSendMessage({
                    path: { chat_id: 'c1' },
                    body: {
                        user: { id: 'u1', name: 'U' },
                        messages: [{ attachment_id: 'f'.repeat(65) }],
                    },
                }),
                (e) => e instanceof ZodError,
            );
            assert.equal(server.requests.length, 0);
        });
    });

    describe('userCreate', () => {
        test('POST /users with body.user', async () => {
            server.respondWith({
                status: 201,
                body: {
                    status: true,
                    data: { user: { id: 'u1', name: 'N', created_at: '1', updated_at: '1' } },
                },
            });
            await sdk.api.userCreate({ body: { user: { id: 'u1', name: 'N' } } });
            assert.equal(server.lastRequest!.method, 'POST');
            assert.equal(server.lastRequest!.path, '/api/v1/users');
            const body = server.lastRequest!.body as JsonBody;
            assert.deepEqual(body.user, { id: 'u1', name: 'N' });
        });

        test('Zod rejects invalid email format', async () => {
            await assert.rejects(
                sdk.api.userCreate({ body: { user: { id: 'u1', name: 'N', email: 'not-an-email' } } }),
                (e) => e instanceof ZodError,
            );
        });
    });

    describe('chatAddParticipants', () => {
        test('POST /chats/{chat_id}/participants with body.participants', async () => {
            server.respondWith(loadFixture('chats/add-participants/success'));
            await sdk.api.chatAddParticipants({
                path: { chat_id: 'c1' },
                body: { participants: [{ id: 'p1', name: 'Alice' }] },
            });
            assert.equal(server.lastRequest!.path, '/api/v1/chats/c1/participants');
            const body = server.lastRequest!.body as JsonBody;
            assert.deepEqual(body.participants, [{ id: 'p1', name: 'Alice' }]);
        });
    });

    describe('chatDelete', () => {
        test('DELETE /chats/{chat_id}', async () => {
            server.respondWith({ status: 200, body: { status: true } });
            await sdk.api.chatDelete({ path: { chat_id: 'c1' } });
            assert.equal(server.lastRequest!.method, 'DELETE');
            assert.match(server.lastRequest!.path!, /^\/api\/v1\/chats\/c1/);
        });
    });

    describe('chatSendTyping', () => {
        test('PUT /chats/{chat_id}/typing/{user_id}', async () => {
            server.respondWith(loadFixture('chats/send-typing/success'));
            await sdk.api.chatSendTyping({ path: { chat_id: 'c1', user_id: 'u1' } });
            assert.equal(server.lastRequest!.method, 'PUT');
            assert.equal(server.lastRequest!.path, '/api/v1/chats/c1/typing/u1');
        });

        test('sends ?time=N when the time query param is provided', async () => {
            server.respondWith(loadFixture('chats/send-typing/success'));
            await sdk.api.chatSendTyping({ path: { chat_id: 'c1', user_id: 'u1' }, query: { time: 30 } });
            assert.match(server.lastRequest!.path!, /\/typing\/u1\?time=30$/);
        });

        test('Zod rejects time above the max (60)', async () => {
            await assert.rejects(
                sdk.api.chatSendTyping({ path: { chat_id: 'c1', user_id: 'u1' }, query: { time: 99 } }),
                (e) => e instanceof ZodError,
            );
        });
    });

    describe('participant rights', () => {
        test('chatGetParticipantRights: GET /chats/{chat_id}/participants/{user_id}/rights', async () => {
            server.respondWith({ status: 200, body: { status: true, rights: { send_messages: false } } });
            const r = await sdk.api.chatGetParticipantRights<{ rights: Record<string, unknown> }>({
                path: { chat_id: 'c1', user_id: 'u1' },
            });
            assert.equal(server.lastRequest!.method, 'GET');
            assert.equal(server.lastRequest!.path, '/api/v1/chats/c1/participants/u1/rights');
            assert.deepEqual(r.rights, { send_messages: false });
        });

        test('chatUpdateParticipantRights: PUT rights body (nullable values pass through)', async () => {
            server.respondWith({ status: 200, body: { status: true } });
            await sdk.api.chatUpdateParticipantRights({
                path: { chat_id: 'c1', user_id: 'u1' },
                body: { send_messages: false, pin_messages: 'for_everyone', can_press_buttons: null },
            });
            const req = server.lastRequest!;
            assert.equal(req.method, 'PUT');
            assert.equal(req.path, '/api/v1/chats/c1/participants/u1/rights');
            assert.deepEqual(req.body, {
                send_messages: false,
                pin_messages: 'for_everyone',
                can_press_buttons: null,
            });
        });

        test('chatUpdateParticipantRights: Zod rejects an invalid enum right', async () => {
            await assert.rejects(
                sdk.api.chatUpdateParticipantRights({
                    path: { chat_id: 'c1', user_id: 'u1' },
                    body: { edit_messages: 'bogus' as 'any' },
                }),
                (e) => e instanceof ZodError,
            );
        });

        test('chatUpdateParticipantRights: Zod rejects an empty body (minProperties: 1)', async () => {
            // The spec sets minProperties: 1; the generator enforces it, so an empty
            // rights object is rejected client-side before any request is made.
            await assert.rejects(
                sdk.api.chatUpdateParticipantRights({ path: { chat_id: 'c1', user_id: 'u1' }, body: {} }),
                (e) => e instanceof ZodError,
            );
        });

        test('chatDeleteParticipantRights: DELETE /chats/{chat_id}/participants/{user_id}/rights', async () => {
            server.respondWith({ status: 200, body: { status: true } });
            await sdk.api.chatDeleteParticipantRights({ path: { chat_id: 'c1', user_id: 'u1' } });
            assert.equal(server.lastRequest!.method, 'DELETE');
            assert.equal(server.lastRequest!.path, '/api/v1/chats/c1/participants/u1/rights');
        });
    });

    describe('header params (Prefer)', () => {
        test('chatUpdateMessage forwards the Prefer header and returns the represented message', async () => {
            // The backend decides whether to echo the entity (based on the Prefer header);
            // the SDK just forwards the header and passes the response body straight back.
            // This asserts both sides at the mock level — the real "represent only when
            // asked" contract is a live-test concern.
            server.respondWith(loadFixture('chats/update-message/success-with-return-message'));
            const r = await sdk.api.chatUpdateMessage<{ message: { id: string } }>({
                path: { chat_id: 'c1', message: 'm1' },
                header: { Prefer: 'return=representation' },
                body: { message: { text: 'x' } },
            });
            assert.equal(server.lastRequest!.headers.prefer, 'return=representation');
            assert.equal(r.message.id, 'm1');
        });

        test('Zod rejects an invalid Prefer value', async () => {
            await assert.rejects(
                sdk.api.chatUpdateMessage({
                    path: { chat_id: 'c1', message: 'm1' },
                    header: { Prefer: 'bogus' as 'return=minimal' },
                    body: { message: { text: 'x' } },
                }),
                (e) => e instanceof ZodError,
            );
        });
    });

    describe('typed responses', () => {
        test('chatList returns ChatListResponse by default (no explicit generic)', async () => {
            server.respondWith(loadFixture('chats/list/success'));
            // No <T> passed: the return type defaults to the generated ChatListResponse.
            // `res.status` / `res.pagination` are statically known — if the default were
            // still `unknown`, accessing these would be a compile error, so this test
            // doubles as a type-level guard for the response wiring.
            const res = await sdk.api.chatList({ query: { limit: 10 } });
            assert.equal(typeof res.status, 'boolean');
            assert.ok(res.pagination);
        });
    });

    describe('chatSetWebhook', () => {
        test('Zod rejects a body with neither disabled nor url', async () => {
            // anyOf: [{required:[disabled]}, {required:[url]}] — an empty {} satisfies neither.
            await assert.rejects(
                sdk.api.chatSetWebhook({ path: { chat_id: 'c1' }, body: {} as { url: string } }),
                (e) => e instanceof ZodError,
            );
        });

        test('PUT /chats/{chat_id}/webhook with disabled only is accepted', async () => {
            server.respondWith({ status: 200, body: { status: true } });
            await sdk.api.chatSetWebhook({ path: { chat_id: 'c1' }, body: { disabled: true } });
            const req = server.lastRequest!;
            assert.equal(req.method, 'PUT');
            assert.equal(req.path, '/api/v1/chats/c1/webhook');
            assert.deepEqual(req.body, { disabled: true });
        });
    });

    describe('surface', () => {
        test('.api exposes all 34 operationIds', () => {
            const names = Object.keys(sdk.api).sort();
            assert.equal(names.length, 34);
            for (const expected of [
                'chatList',
                'chatCreate',
                'chatShow',
                'chatUpdate',
                'chatDelete',
                'chatParticipants',
                'chatAddParticipants',
                'chatGetParticipantRights',
                'chatUpdateParticipantRights',
                'chatDeleteParticipantRights',
                'chatDeleteParticipants',
                'chatMessages',
                'chatSendMessage',
                'chatUpdateMessage',
                'chatSendTyping',
                'chatSetWebhook',
                'chatSetS3Credentials',
                'resourceUploadUrl',
                'resourceVerify',
                'resourceShow',
                'userCreate',
                'userShow',
                'userUpdate',
                'userDelete',
                'userChats',
                'userAddFcmToken',
                'tenantSetS3Credentials',
                'tenantSetWebhookSettings',
                'tenantSetFirebaseConfigForJs',
                'tenantSetFirebaseServiceAccount',
                'tenantSetFirebaseFcmVapid',
                'tenantSetPushNotificationsSettings',
                'tenantSetParticipantsListingSettings',
                'tenantClearData',
            ]) {
                assert.ok(names.includes(expected), `missing ${expected}`);
            }
        });
    });
});
