// Sign-in for the three entry pages: restaurant people, the sales team and platform administrators.
export const signInAs = async (page, path, credentials) => {
  await page.locator('#username').fill(credentials.username);
  await page.locator('#password').fill(credentials.password);
  await page.locator('#password').press('Enter');
  await page.waitForURL(u => u.pathname !== path, {timeout: 15000});
  await page.waitForLoadState('load');
};
export const loginAt = path => async (page, {url, credentials}) => {
  // The Nepali tests use the same account and its language stays; this is what a tap on "English" leaves behind.
  if (path === '/login') await page.addInitScript(() => { if (location.pathname === '/login') sessionStorage.setItem('bb.locale.picked', 'en'); });
  await page.goto(url(path), {waitUntil: 'load'});
  await signInAs(page, path, credentials);
};
export const login = loginAt('/login');
