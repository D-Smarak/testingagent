// Sign-in for the bench shop. The page keeps the session in localStorage.
export const login = async (page, {url, credentials}) => {
  await page.goto(url('/login'), {waitUntil: 'load'});
  await page.locator('#email').fill(credentials.email);
  await page.locator('#pw').fill(credentials.password);
  await page.locator('#signin').click();
  await page.waitForFunction(() => !!localStorage.getItem('tb-token'), null, {timeout: 5000});
};
