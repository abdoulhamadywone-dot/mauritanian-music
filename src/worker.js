export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return Response.json({
        ok: true,
        service: "Mauritanian Music",
        storage: "connected"
      });
    }

    return Response.json(
      { error: "Route API introuvable" },
      { status: 404 }
    );
  }
};