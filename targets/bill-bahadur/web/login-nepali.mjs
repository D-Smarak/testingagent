// Signs in to the restaurant with Nepali picked on the sign-in page, as a person would do it. The account's own language wins over the
// device's, so only this pick, and not a cookie, makes the screens Nepali.
import {signInAs} from './login.mjs';
export const login = async (page, {url, credentials}) => {
  // What a tap on "नेपाली" leaves behind, also when the device is Nepali already and there is nothing to tap.
  await page.addInitScript(() => { if (location.pathname === '/login') sessionStorage.setItem('bb.locale.picked', 'ne'); });
  await page.context().addCookies([{name: 'bb_locale', value: 'ne', url: url('/login')}]);
  await page.goto(url('/login'), {waitUntil: 'load'});
  await signInAs(page, '/login', credentials);
  const lang = await page.evaluate(() => document.documentElement.lang);
  if (lang !== 'ne') throw Error(`signed in, but the screens are in "${lang}" and not in Nepali`);
};
