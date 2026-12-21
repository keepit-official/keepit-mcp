import { randomInt } from 'crypto';

const LOWER_ALPHANUMERIC = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** Random `[a-z0-9]` string from a cryptographically secure source (`crypto.randomInt`). */
export const randomLowerAlphanumeric = (length: number): string => {
    let result = '';

    for (let i = 0; i < length; i++) {
        result += LOWER_ALPHANUMERIC[randomInt(LOWER_ALPHANUMERIC.length)];
    }

    return result;
};
