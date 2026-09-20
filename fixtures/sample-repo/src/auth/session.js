// Session cookie handling for the sample app.
export function readSessionCookie(request) {
  return (
    request.headers.cookie
      ?.split("; ")
      .find((pair) => pair.startsWith("sid="))
      ?.slice(4) ?? null
  );
}
export function writeSessionCookie(response, sid) {
  response.setHeader("set-cookie", `sid=${sid}; HttpOnly; SameSite=Lax`);
}
