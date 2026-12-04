const assert = require('node:assert/strict');
const { createCipheriv, createHash, randomBytes } = require('node:crypto');
const { test } = require('node:test');
const { readZoomContext, readZoomMeeting } = require('../zoom-meeting');

const credentials = { clientId: 'example-app', clientSecret: 'example-secret' };
const now = Date.UTC(2026, 11, 2);
const meeting = {
    aud: credentials.clientId,
    iss: 'marketplace.zoom.us',
    typ: 'meeting',
    mid: 'test-meeting',
    uid: 'test-user',
    iid: 'test-invitation',
    exp: now + 60_000
};

function encodeContext(claims) {
    const key = createHash('sha256').update(credentials.clientSecret).digest();
    const iv = randomBytes(12);
    const aad = Buffer.from('test associated data');
    const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(aad);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(claims), 'utf8'), cipher.final()]);
    const lengths = Buffer.alloc(6);
    lengths.writeUInt16LE(aad.length);
    lengths.writeUInt32LE(encrypted.length, 2);
    return Buffer.concat([
        Buffer.of(iv.length), iv, lengths.subarray(0, 2), aad,
        lengths.subarray(2), encrypted, cipher.getAuthTag()
    ]).toString('base64url');
}

test('accepts an authenticated, unexpired Zoom meeting invitation', () => {
    assert.deepEqual(readZoomMeeting(encodeContext(meeting), credentials, now), {
        meetingId: 'test-meeting', userId: 'test-user', invitationId: 'test-invitation'
    });
});

test('rejects a nonmeeting, expired, or different app context', () => {
    for (const change of [
        { typ: 'panel' },
        { exp: now },
        { aud: 'different-app' },
        { mid: '' },
        { iss: 'different-issuer' }
    ]) {
        assert.equal(readZoomMeeting(encodeContext({ ...meeting, ...change }), credentials, now), null);
    }
});

test('accepts a signed Apps panel launch for account access without a meeting', () => {
    const panel = { ...meeting, typ: 'panel', mid: undefined, iid: undefined };
    const token = encodeContext(panel);
    assert.deepEqual(readZoomContext(token, credentials, now), {
        meetingId: null, userId: 'test-user', invitationId: null
    });
    assert.equal(readZoomMeeting(token, credentials, now), null);
    assert.equal(readZoomContext(encodeContext({ ...panel, typ: 'chat' }), credentials, now), null);
});

test('rejects invalid Zoom context and credentials', () => {
    const token = encodeContext(meeting);
    assert.equal(readZoomMeeting('broken-token', credentials, now), null);
    assert.equal(readZoomMeeting(token, { ...credentials, clientSecret: 'different-secret' }, now), null);
});
