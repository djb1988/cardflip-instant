// The public door. It passes each request to the picture server and nothing else.
export const onRequest = ({ request, env }) => env.SERVER.fetch(request);
