/** Price after a discount given as a share (0.25 is 25%), in whole rupees. */
export const discounted = (price, share) => Math.floor(price * (1 - share));
