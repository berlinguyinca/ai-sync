/**
 * Linear-time trailing trim of any character in `chars`. Replaces `/[chars]+$/` regexes, which
 * are quadratic on a long run that is not at the end of the string.
 */
export function trimEndChars(s: string, chars: string): string {
	let end = s.length;
	while (end > 0 && chars.includes(s.charAt(end - 1))) end--;
	return s.slice(0, end);
}
