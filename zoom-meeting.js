const { createDecipheriv, createHash } = require('node:crypto');

function readZoomContext(token, { clientId, clientSecret }, now = Date.now()) {
    if (!clientId || !clientSecret || typeof token !== 'string' || token.length > 8192 ||
        !/^[a-z0-9+/_-]+={0,2}$/i.test(token)) return null;

    try {
        const packet = Buffer.from(token, 'base64url');
        const ivEnd = 1 + packet.readUInt8(0);
        const aadStart = ivEnd + 2;
        const aadEnd = aadStart + packet.readUInt16LE(ivEnd);
        const payloadStart = aadEnd + 4;
        const payloadLength = packet.readUInt32LE(aadEnd);
        const payloadEnd = payloadStart + payloadLength;
        if (ivEnd <= 1 || payloadLength === 0 || payloadEnd + 16 !== packet.length) return null;

        const key = createHash('sha256').update(clientSecret).digest();
        const cipher = createDecipheriv('aes-256-gcm', key, packet.subarray(1, ivEnd), { authTagLength: 16 });
        cipher.setAAD(packet.subarray(aadStart, aadEnd));
        cipher.setAuthTag(packet.subarray(payloadEnd));
        const claims = JSON.parse(Buffer.concat([
            cipher.update(packet.subarray(payloadStart, payloadEnd)),
            cipher.final()
        ]).toString('utf8'));

        const expiry = Number(claims.exp);
        const expiresAt = expiry < 1e12 ? expiry * 1000 : expiry;
        if (!Number.isFinite(expiresAt) || expiresAt <= now ||
            claims.iss !== 'marketplace.zoom.us' || claims.aud !== clientId ||
            !validId(claims.uid) ||
            (claims.typ !== 'panel' && (claims.typ !== 'meeting' || !validId(claims.mid)))) {
            return null;
        }

        return {
            meetingId: claims.typ === 'meeting' ? claims.mid : null,
            userId: claims.uid,
            invitationId: validId(claims.iid) ? claims.iid : null
        };
    } catch {
        return null;
    }
}

function readZoomMeeting(token, config, now) {
    const context = readZoomContext(token, config, now);
    return context?.meetingId ? context : null;
}

function validId(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

module.exports = { readZoomContext, readZoomMeeting, validId };
