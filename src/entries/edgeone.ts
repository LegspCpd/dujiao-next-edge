import { handle } from './edgeone-lib';

export function onRequest(context: any): Promise<Response> {
  return handle(context);
}

export default onRequest;
