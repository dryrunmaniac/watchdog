/** Case-insensitive lookup in a { name: value } header object; "" when absent. */
export function headerValue(headers, name) {
  const key = Object.keys(headers || {}).find((k) => k.toLowerCase() === name);
  return key ? headers[key] : "";
}
