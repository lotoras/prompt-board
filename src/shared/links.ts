/** Only absolute web URLs can leave Prompt Board through the system browser. */
export function isWebUrl(url: string): boolean {
  return /^https?:\/\//i.test(url) && URL.canParse(url)
}
