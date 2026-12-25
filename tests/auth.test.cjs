const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const cdp = require('../lib/cdp');

test('auth inspect and image capture stop when the context guard fails', async () => {
  let sent = 0;
  const fake = { evalChecked: async () => false, send: async () => sent++ };
  await assert.rejects(cdp.inspectAuth(fake, { guardExpression: 'false', captchaSelector: '#c' }), /guard/);
  await assert.rejects(cdp.captureUniquePng(fake, '#c', 'false'), /guard/);
  await assert.rejects(cdp.waitForUserAuth(fake, { guardExpression: 'true' }), /ready selector/);
  assert.equal(sent, 0);
});

test('auth inspect reports a blocking unique captcha', async () => {
  const fake = {
    evalChecked: async expression => {
      if (expression === 'true') return true;
      assert.match(expression, /#captcha-box/);
      assert.match(expression, /#ready/);
      return { loginVisible: false, captchaVisible: true, ready: false, blocked: true, businessWrites: 0 };
    }
  };
  const state = await cdp.inspectAuth(fake, {
    guardExpression: 'true',
    captchaSelector: '#captcha-box',
    readySelector: '#ready'
  });
  assert.equal(state.blocked, true);
  assert.equal(state.captchaVisible, true);
});

test('user auth wait times out while still blocked', async () => {
  const fake = {
    evalChecked: async expression => expression === 'true'
      ? true
      : { loginVisible: false, captchaVisible: true, ready: false, blocked: true, businessWrites: 0 }
  };
  await assert.rejects(
    cdp.waitForUserAuth(fake, {
      guardExpression: 'true',
      captchaSelector: '#c',
      readySelector: '#ready',
      timeoutMs: 20,
      intervalMs: 5,
      onWait: () => {}
    }),
    { code: 'USER_AUTH_REQUIRED' }
  );
});

test('auth counts a visible blocker while hidden elements leave the business page ready', async () => {
  const element = (visible, hiddenAncestor = false) => ({
    isConnected: true,
    closest: () => hiddenAncestor ? {} : null,
    checkVisibility: () => visible,
    getBoundingClientRect: () => ({ width: 100, height: 50 })
  });
  const matches = { '#c': [element(false), element(true, true)], '#ready': [element(true)] };
  const fake = {
    evalChecked: async expression => vm.runInNewContext(expression, {
      document: { querySelectorAll: selector => matches[selector] }
    })
  };
  const auth = { guardExpression: 'true', captchaSelector: '#c', readySelector: '#ready' };
  let prompts = 0;
  const ready = await cdp.waitForUserAuth(fake, { ...auth, onWait: () => prompts++ });
  assert.equal(ready.ready, true);
  assert.equal(ready.blocked, false);
  assert.equal(prompts, 0);

  matches['#c'].push(element(true));
  const blocked = await cdp.inspectAuth(fake, auth);
  assert.equal(blocked.ready, true);
  assert.equal(blocked.blocked, true);
});

test('one handoff resumes on business readiness without prompting during loading', async () => {
  let attempts = 0;
  const fake = {
    evalChecked: async expression => {
      if (expression === 'true') return true;
      const blocked = ++attempts === 2 || attempts === 3;
      return { blocked, ready: attempts >= 3 };
    }
  };
  let prompts = 0;
  const state = await cdp.waitForUserAuth(fake, {
    guardExpression: 'true',
    readySelector: '#ready',
    captchaSelector: '#c',
    timeoutMs: 1000,
    readyTimeoutMs: 500,
    intervalMs: 5,
    onWait: () => { prompts++; }
  });
  assert.equal(attempts, 4);
  assert.equal(prompts, 1);
  assert.equal(state.ready, true);
  assert.equal(state.blocked, false);
});

test('a slow page without an auth blocker times out silently', async () => {
  const fake = {
    evalChecked: async expression => expression === 'true' ? true : { blocked: false, ready: false }
  };
  await assert.rejects(cdp.waitForUserAuth(fake, {
    guardExpression: 'true',
    readySelector: '#ready',
    timeoutMs: 1000,
    readyTimeoutMs: 15,
    intervalMs: 5,
    onWait: () => assert.fail('A slow page should not prompt the user')
  }), { code: 'USER_AUTH_NOT_READY' });
});

test('auth ignores tiny decoy elements and falls back to getComputedStyle when checkVisibility is absent', async () => {
  const makeEl = (width, height, visibility = 'visible', opacity = '1') => ({
    isConnected: true,
    closest: () => null,
    getBoundingClientRect: () => ({ width, height }),
    _style: { visibility, opacity }
  });
  const matches = {
    '#login': [makeEl(4, 4), makeEl(120, 40, 'hidden', '1'), makeEl(120, 40, 'visible', '0')],
    '#ready': [makeEl(200, 100, 'visible', '1')]
  };
  const fake = {
    evalChecked: async expression => vm.runInNewContext(expression, {
      document: { querySelectorAll: selector => matches[selector] || [] },
      window: { getComputedStyle: el => el._style }
    })
  };
  const ready = await cdp.inspectAuth(fake, { guardExpression: 'true', loginSelector: '#login', readySelector: '#ready' });
  assert.equal(ready.loginVisible, false);
  assert.equal(ready.ready, true);
  assert.equal(ready.blocked, false);
  assert.equal(ready.businessWrites, 0);

  matches['#login'].push(makeEl(120, 40, 'visible', '1'));
  const blocked = await cdp.inspectAuth(fake, { guardExpression: 'true', loginSelector: '#login', readySelector: '#ready' });
  assert.equal(blocked.loginVisible, true);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.businessWrites, 0);
});

test('login handoff extends readyTimeoutMs to timeoutMs, emits tab indicator warn then ok, and resumes once', async () => {
  let polls = 0;
  const indicatorCalls = [];
  const fake = {
    _tabIndicatorActive: true,
    ownerTag: 'agent-A',
    eval: async src => {
      indicatorCalls.push(src);
      return { result: { value: { active: true } } };
    },
    evalChecked: async expression => {
      if (expression === 'true') return true;
      polls++;
      const loginVisible = polls <= 2;
      return { loginVisible, captchaVisible: false, blocked: loginVisible, ready: polls >= 3, businessWrites: 0 };
    }
  };
  let prompts = 0;
  const state = await cdp.waitForUserAuth(fake, {
    guardExpression: 'true',
    loginSelector: '#login',
    readySelector: '#ready',
    readyTimeoutMs: 10,
    timeoutMs: 1000,
    intervalMs: 15,
    onWait: (_msg, observed) => {
      prompts++;
      assert.equal(observed.loginVisible, true);
      assert.equal(observed.businessWrites, 0);
    }
  });
  assert.equal(prompts, 1);
  assert.equal(state.ready, true);
  assert.equal(state.blocked, false);
  assert.equal(state.businessWrites, 0);
  assert.equal(indicatorCalls.length, 2);
  assert.match(indicatorCalls[0], /"tone":"warn"/);
  assert.match(indicatorCalls[1], /"tone":"ok"/);
});

test('waitForUserAuth rejects invalid timeout and polling bounds', async () => {
  const fake = { evalChecked: async () => true };
  for (const opts of [
    { timeoutMs: 0 },
    { timeoutMs: 300001 },
    { readyTimeoutMs: 0 },
    { intervalMs: 0 }
  ]) {
    await assert.rejects(
      cdp.waitForUserAuth(fake, { guardExpression: 'true', readySelector: '#ready', ...opts }),
      /Invalid auth wait bounds/
    );
  }
});
