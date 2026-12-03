const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createZoomClientAuth, getZoomProfile } = require('../zoom-client-auth');

const config = {
    clientId: 'test-app',
    clientSecret: 'test-secret',
    homeUrl: 'https://game.example/',
    redirectUri: 'https://game.example/auth/zoom/callback'
};
const meeting = { userId: 'test-player', meetingId: 'test-meeting' };

test('native OAuth binds a challenge to one Zoom user, meeting, and client', () => {
    const auth = createZoomClientAuth();
    const { state, codeChallenge } = auth.begin(meeting, config);
    assert.equal(auth.consume(state, { ...meeting, userId: 'other-player' }, config), null);
    assert.equal(auth.consume(state, { ...meeting, meetingId: 'other-meeting' }, config), null);
    assert.equal(auth.consume(state, meeting, { ...config, clientId: 'other-client' }), null);
    assert.equal(auth.consume(state, meeting, config), codeChallenge);
    assert.equal(auth.consume(state, meeting, config), null);
});

test('native OAuth exchanges the code with the matching credentials and reads the profile', async () => {
    const urls = [];
    const profile = await getZoomProfile(config, 'test-code', 'test-verifier', config.homeUrl, async (url, options) => {
        urls.push(url);
        if (url === 'https://zoom.us/oauth/token') {
            assert.equal(options.body.get('code'), 'test-code');
            assert.equal(options.body.get('code_verifier'), 'test-verifier');
            assert.equal(options.body.get('redirect_uri'), config.homeUrl);
            assert.equal(options.headers.Authorization, 'Basic ' + Buffer.from('test-app:test-secret').toString('base64'));
            return { ok: true, json: async () => ({ access_token: 'test-token' }) };
        }

        assert.equal(options.headers.Authorization, 'Bearer test-token');
        return { ok: true, json: async () => ({ id: meeting.userId }) };
    });

    assert.deepEqual(urls, ['https://zoom.us/oauth/token', 'https://api.zoom.us/v2/users/me']);
    assert.equal(profile.id, meeting.userId);
});

test('native OAuth rejects unconfigured redirect destinations', async () => {
    await assert.rejects(getZoomProfile(config, 'test-code', 'test-verifier', 'https://other.example/', () => {
        assert.fail('An unconfigured redirect must fail before contacting Zoom');
    }), /Unexpected Zoom OAuth redirect/);
});
