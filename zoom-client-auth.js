const { randomBytes } = require('node:crypto');

function createZoomClientAuth() {
    const pending = new Map();

    return {
        begin(meeting, config) {
            const now = Date.now();
            for (const [state, entry] of pending) {
                if (entry.expiresAt <= now ||
                    (entry.userId === meeting.userId && entry.clientId === config.clientId)) {
                    pending.delete(state);
                }
            }
            if (pending.size >= 500) return null;

            const state = randomBytes(24).toString('base64url');
            const verifier = randomBytes(48).toString('base64url');
            pending.set(state, {
                verifier, userId: meeting.userId, meetingId: meeting.meetingId,
                clientId: config.clientId, expiresAt: now + 5 * 60 * 1000
            });
            // Zoom's in-client SDK accepts the plain PKCE challenge.
            return { state, codeChallenge: verifier };
        },

        consume(state, meeting, config) {
            const entry = pending.get(state);
            if (!entry || entry.expiresAt <= Date.now() || entry.userId !== meeting.userId ||
                entry.meetingId !== meeting.meetingId || entry.clientId !== config.clientId) return null;

            pending.delete(state);
            return entry.verifier;
        }
    };
}

async function getZoomProfile(config, code, verifier, redirectUri = config.homeUrl, request = fetch) {
    const redirect = new URL(redirectUri).href;
    if (![config.homeUrl, config.redirectUri].some(url => new URL(url).href === redirect)) {
        throw new Error('Unexpected Zoom OAuth redirect');
    }

    const tokenResponse = await request('https://zoom.us/oauth/token', {
        method: 'POST',
        headers: {
            Authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')}`
        },
        body: new URLSearchParams({
            grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000)
    });
    if (!tokenResponse.ok) throw new Error('Zoom denied the authorization code');

    const tokens = await tokenResponse.json();
    if (!tokens.access_token) throw new Error('Zoom did not return an access token');

    const profileResponse = await request('https://api.zoom.us/v2/users/me', {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000)
    });
    if (!profileResponse.ok) throw new Error('Could not retrieve the Zoom profile');

    return profileResponse.json();
}

module.exports = { createZoomClientAuth, getZoomProfile };
