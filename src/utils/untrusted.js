/**
 * Everything a page controls (text, titles, element names) goes to the model inside this
 * wrapper. A page must not be able to end the wrapper early, so any copy of the tag inside
 * the data has its "<" written as the JSON escape \u003c: same data, no forged boundary.
 */
export function wrapUntrustedPageData(data) {
  const body = JSON.stringify(data, null, 2).replace(/<(?=\/?\s*untrusted_webpage_content)/gi, '\\u003c');
  return `<untrusted_webpage_content>\n${body}\n</untrusted_webpage_content>`;
}
