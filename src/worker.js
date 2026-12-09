export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return Response.json({
        ok: true,
        service: "Mauritanian Music",
        r2Configured: Boolean(env.MUSIC_STORE)
      });
    }

    return Response.json(
      { error: "Route API introuvable" },
      { status: 404 }
    );
  }
};