/** The slice of `fetch` the adapters use — narrow so tests pass a plain function. */
export type HttpFetch = (url: string, init?: RequestInit) => Promise<Response>;

/** The text as JSON, not yet parsed into anything. */
export const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    // unread-failure: a caller that needs JSON has a schema that refuses null, and one that expects a
    // page reads the text
    return null;
  }
};

/** The body of an answer as JSON, not yet parsed into anything. */
export const readJson = async (response: Response): Promise<unknown> =>
  parseJson(await response.text());
