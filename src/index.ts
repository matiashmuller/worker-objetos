export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // CORS para que la página de Astro pueda llamar al Worker
    if (request.method === "OPTIONS") {
      return corsResponse(null, 204);
    }

    if (request.method !== "POST") {
      return corsResponse({ error: "Método no permitido" }, 405);
    }

    let body: any;
    try {
      body = await request.json();
    } catch {
      return corsResponse({ error: "Body inválido" }, 400);
    }

    const { template, templateOrg, destOrg, username, prefix, isPrivate, type, usernames } = body;

    if (!template || !templateOrg || !destOrg || !prefix) {
      return corsResponse({ error: "Faltan parámetros" }, 400);
    }

    if (type === "individual" && !username) {
      return corsResponse({ error: "Falta username" }, 400);
    }

    if (type === "group" && (!usernames || usernames.length === 0)) {
      return corsResponse({ error: "Faltan usernames del grupo" }, 400);
    }

    const token = env.GITHUB_TOKEN;
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "obj1-worker",
    };

    const repoName = type === "individual"
      ? `${prefix}-${username}`
      : `${prefix}-${usernames.join("-")}`;

    try {
      // 1. Crear repo desde template
      const createRes = await fetch(
        `https://api.github.com/repos/${templateOrg}/${template}/generate`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            owner: destOrg,
            name: repoName,
            private: isPrivate ?? true,
          }),
        }
      );

      if (!createRes.ok && createRes.status !== 422) {
        const detail = await createRes.json() as any;
        return corsResponse({ error: "Error creando repo", detail }, 500);
      }

      // 2. Esperar a que el repo esté disponible
      let repoReady = false;
      for (let i = 0; i < 10; i++) {
        const check = await fetch(
          `https://api.github.com/repos/${destOrg}/${repoName}`,
          { headers }
        );
        if (check.ok) { repoReady = true; break; }
        await new Promise(r => setTimeout(r, 1000));
      }

      if (!repoReady) {
        return corsResponse({ error: "El repo no estuvo disponible a tiempo" }, 500);
      }

      // 3. Invitar usuario(s)
      const toInvite = type === "individual" ? [username] : usernames;

      for (const user of toInvite) {
        await fetch(
          `https://api.github.com/repos/${destOrg}/${repoName}/collaborators/${user}`,
          {
            method: "PUT",
            headers,
            body: JSON.stringify({ permission: "push" }),
          }
        );
      }

      return corsResponse({
        status: "ok",
        repoUrl: `https://github.com/${destOrg}/${repoName}`,
      }, 200);

    } catch (err) {
      return corsResponse({ error: String(err) }, 500);
    }
  }
};

function corsResponse(body: any, status: number): Response {
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
  return new Response(
    body !== null ? JSON.stringify(body) : null,
    { status, headers }
  );
}

interface Env {
  GITHUB_TOKEN: string;
}