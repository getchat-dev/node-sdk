import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ChatMessagesInput } from '../../src/generated/operations.js';
import { makeLiveSdk, SKIP_REASON, uid } from './_helpers.js';

type SentMessage = { id: string; text: string; sentAt: number; acknowledgedAt: number };
const now = () => Math.floor(Date.now() / 1000);
const utc = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 19);

describe('live: chatMessages date filters', { skip: SKIP_REASON }, () => {
    const sdk = makeLiveSdk();
    const owner = { id: uid('dates-owner'), name: 'Date filter test' };
    const chat = uid('dates-chat');
    const otherChat = uid('dates-other');
    const createdChats: string[] = [];
    const editedText = 'Created before the range, edited inside it';
    let createdOwner = false;
    let early: SentMessage, first: SentMessage, second: SentMessage, late: SentMessage, foreign: SentMessage;
    let editStarted: number, editFinished: number;

    async function send(chatId: string, text: string) {
        // Start each write in a fresh UTC second so adjacent request intervals cannot overlap.
        await delay(1100 - (Date.now() % 1000));
        const sentAt = now();
        const { message_ids } = await sdk.api.chatSendMessage({
            path: { chat_id: chatId },
            body: { user: owner, messages: [{ text, disable_notification: true }] },
        });
        const acknowledgedAt = now();
        assert.equal(message_ids?.length, 1);
        assert.ok(typeof message_ids[0] === 'string' && message_ids[0].length > 0);
        return { id: message_ids[0], text, sentAt, acknowledgedAt };
    }

    async function expectPage(
        query: ChatMessagesInput['query'],
        expected: SentMessage[],
        total = expected.length,
        chatId = chat,
    ) {
        const { status, messages, messages_sort, meta, pagination } = await sdk.api.chatMessages({
            path: { chat_id: chatId },
            query,
        });
        const ids = expected.map((message) => message.id);
        assert.equal(status, true);
        assert.deepEqual(messages_sort, ids);
        assert.deepEqual(Object.keys(messages).sort(), [...ids].sort());
        if (expected.length === 0) assert.deepEqual(messages, []);
        for (const { id, text, sentAt, acknowledgedAt } of expected) {
            const actual = messages[id];
            assert.equal(actual.id, id);
            assert.equal(actual.text, text);
            assert.ok(
                Number.isInteger(actual.created_at) &&
                    sentAt <= actual.created_at &&
                    actual.created_at <= acknowledgedAt,
                `created_at for "${text}" must be in [${sentAt}, ${acknowledgedAt}], got ${actual.created_at}`,
            );
        }
        assert.equal(meta.total, total);
        assert.equal(meta.output, ids.length);
        const pages = Math.ceil(total / (query?.limit ?? 50));
        assert.equal(pagination.total, pages);
        assert.equal(pagination.current, Math.min(query?.page ?? 1, pages));
        return messages;
    }

    before(async () => {
        await sdk.api.userCreate({ body: { user: owner } });
        createdOwner = true;
        for (const id of [chat, otherChat]) {
            await sdk.api.chatCreate({ body: { chat: { id, title: 'Date filter test', type: 'group', owner } } });
            createdChats.push(id);
        }

        early = await send(chat, 'Before range');
        first = await send(chat, 'Start of range');
        second = await send(chat, 'Second in range');
        foreign = await send(otherChat, 'Other chat, same range');
        editStarted = now();
        await sdk.api.chatUpdateMessage({
            path: { chat_id: chat, message: early.id },
            body: { message: { text: editedText } },
        });
        editFinished = now();
        early.text = editedText;
        late = await send(chat, 'End of range');
    });

    after(async () => {
        try {
            await Promise.all(createdChats.map((id) => sdk.api.chatDelete({ path: { chat_id: id } })));
        } finally {
            if (createdOwner) await sdk.api.userDelete({ path: { user_id: owner.id } });
        }
    });

    test('created_from alone excludes earlier messages', async () => {
        await expectPage({ created_from: utc(first.sentAt) }, [first, second, late]);
    });

    test('created_to alone returns earlier messages', async () => {
        await expectPage({ created_to: utc(late.sentAt) }, [early, first, second]);
    });

    test('both bounds select only matching messages from the requested chat', async () => {
        const query = { created_from: utc(first.sentAt), created_to: utc(late.sentAt) };
        await expectPage(query, [first, second]);
        await expectPage(query, [foreign], 1, otherChat);
    });

    test('a message edited inside the range stays in its creation window and reports its edit time', async () => {
        const messages = await expectPage({ created_to: utc(first.sentAt) }, [early]);
        const updated = messages[early.id].updated_at;
        assert.ok(
            updated !== null && Number.isInteger(updated) && editStarted <= updated && updated <= editFinished,
            `updated_at must be in [${editStarted}, ${editFinished}], got ${updated}`,
        );
    });

    test('a message known to have been created in one UTC second belongs to the window starting at that second', async () => {
        const ordered = [early, first, second, late];
        const message = ordered.find((m) => m.sentAt === m.acknowledgedAt);
        assert.ok(message, 'No send was acknowledged in its starting second; exact boundary could not be established');
        const cut = utc(message.sentAt);
        await expectPage({ created_from: cut, created_to: utc(message.sentAt + 1) }, [message]);
        await expectPage({ created_to: cut }, ordered.slice(0, ordered.indexOf(message)));
        await expectPage({ created_from: cut, created_to: cut }, []);
    });

    test('a range after the last message is empty', async () => {
        await expectPage({ created_from: utc(late.acknowledgedAt + 1), created_to: utc(late.acknowledgedAt + 2) }, []);
    });

    test('descending pages and totals use the filtered messages', async () => {
        const query = {
            created_from: utc(first.sentAt),
            created_to: utc(late.sentAt),
            order: 'desc' as const,
            limit: 1,
        };
        await expectPage({ ...query, page: 1 }, [second], 2);
        await expectPage({ ...query, page: 2 }, [first], 2);
    });

    for (const [label, field, query] of [
        ['reversed bounds', 'created_to', { created_from: '2026-07-17T00:00:00', created_to: '2026-07-16T00:00:00' }],
        ['timezone suffix', 'created_from', { created_from: '2026-07-16T00:00:00Z' }],
        ['fractional seconds', 'created_to', { created_to: '2026-07-16T00:00:00.123' }],
        ['invalid calendar date', 'created_from', { created_from: '2026-02-30T00:00:00' }],
    ] as const) {
        test(`rejects ${label} with a 422 error for ${field}`, async () => {
            await assert.rejects(
                sdk.api.chatMessages({ path: { chat_id: chat }, query }),
                (err: Error & { status?: number; body?: { errors?: Record<string, string[]> } }) => {
                    assert.equal(err.status, 422, err.message);
                    const errors = err.body?.errors?.[field];
                    assert.ok(Array.isArray(errors) && errors.length > 0, err.message);
                    assert.ok(
                        errors.every((message) => typeof message === 'string' && message.trim().length > 0),
                        err.message,
                    );
                    return true;
                },
            );
        });
    }
});
