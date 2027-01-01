// Sign-in for the three entry pages: restaurant people, the sales team and platform administrators.
const signIn = page => async (path, credentials) => {
  await page.locator('#username').fill(credentials.username);
  await page.locator('#password').fill(credentials.password);
  await page.locator('#password').press('Enter');
  await page.waitForURL(u => u.pathname !== path, {timeout: 15000});
  await page.waitForLoadState('load');
};
export const loginAt = path => async (page, {url, credentials}) => {
  await page.goto(url(path), {waitUntil: 'load'});
  await signIn(page)(path, credentials);
};
export const login = loginAt('/login');
