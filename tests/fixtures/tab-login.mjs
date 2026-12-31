// Login scenario for tests/integration/web-tab-login.test.ts.
export async function login(page, {url, credentials}) {
  await page.goto(url('/login'));
  await page.locator('input').fill(credentials.password);
  await page.getByRole('button', {name: 'Sign in'}).click();
  await page.waitForURL(u => u.pathname === '/home', {timeout: 3000});
}
