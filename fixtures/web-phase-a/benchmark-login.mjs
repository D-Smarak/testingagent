// Login recipe for the synthetic viewport benchmark.
export async function login(page, {url}) {
  const response = await page.request.post(url('/login'));
  if (!response.ok()) throw Error('Fixture login failed');
}
