import { readSessionCookie } from "./session.js";
export function authMiddleware(request, response, next) {
  request.session = readSessionCookie(request);
  if (!request.session) return response.status(401).end();
  return next();
}
