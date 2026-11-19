// NepoLive-Admin UI login (fields from src/Login/pages/Login.tsx). Credentials arrive via the runner's stdin.
export async function login(page, {url, credentials}) {
  await page.goto(url('/login'), {waitUntil: 'domcontentloaded'});
  await page.locator('input[name="email"]').fill(credentials.email);
  await page.locator('input[name="password"]').fill(credentials.password);
  await page.getByRole('button', {name: /^sign in$/i}).click();
  await page.waitForURL(u => !u.pathname.endsWith('/login'), {timeout: 20000});
  // redux-persist writes asynchronously; save browser state only once the persisted auth holds a user.
  await page.waitForFunction(() => {
    try {
      const auth = JSON.parse(localStorage.getItem('persist:auth') || '{}');
      return !!auth.user && auth.user !== 'null';
    } catch {
      return false;
    }
  }, null, {timeout: 15000});
}
