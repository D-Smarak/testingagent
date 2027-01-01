// Signs in to the restaurant with Nepali picked on the sign-in page, as a person would do it.
import {login as signIn} from './login.mjs';
export const login = async (page, options) => {
  await page.context().addCookies([{name: 'bb_locale', value: 'ne', url: options.url('/login')}]);
  await signIn(page, options);
};
