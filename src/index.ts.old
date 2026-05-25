export interface Env {
  GITHUB_TOKEN: string;
}

interface GitHubTeam {
  name: string;
  slug: string;
  html_url: string;
}

function corsResponse(body: any, status: number): Response {
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
  return new Response(body !== null ? JSON.stringify(body) : null, { status, headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") return corsResponse(null, 204);
    if (request.method !== "POST") return corsResponse({ error: "Método no permitido" }, 405);

    let body: any;
    try {
      body = await request.json();
    } catch {
      return corsResponse({ error: "Body inválido" }, 400);
    }

    const { type } = body;

    if (type === "group") {
      const { action } = body;
      if (action === "list-teams") {
        return await handleListTeams(body, env);
      } else if (action === "accept") {
        return await handleAcceptGroup(body, env);
      } else {
        return corsResponse({ error: "Acción no válida. Usa 'list-teams' o 'accept'." }, 400);
      }
    }

    if (type === "individual") {
      return await handleIndividual(body, env);
    }

    return corsResponse({ error: "Tipo no válido. Usa 'individual' o 'group'." }, 400);
  },
};

// --------------------------------------------------------------
// INDIVIDUAL (ORIGINAL, SIN MODIFICAR)
// --------------------------------------------------------------
async function handleIndividual(body: any, env: Env): Promise<Response> {
  const { template, templateOrg, destOrg, username, prefix, isPrivate } = body;
  if (!template || !templateOrg || !destOrg || !prefix || !username) {
    return corsResponse({ error: "Faltan parámetros para asignación individual" }, 400);
  }

  const token = env.GITHUB_TOKEN;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "obj1-worker",
  };

  const repoName = `${prefix}-${username}`;

  try {
    const createRes = await fetch(
      `https://api.github.com/repos/${templateOrg}/${template}/generate`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ owner: destOrg, name: repoName, private: isPrivate ?? true }),
      }
    );
    if (!createRes.ok && createRes.status !== 422) {
      const detail = await createRes.json();
      return corsResponse({ error: "Error creando repositorio", detail }, 500);
    }

    let repoReady = false;
    for (let i = 0; i < 10; i++) {
      const check = await fetch(`https://api.github.com/repos/${destOrg}/${repoName}`, { headers });
      if (check.ok) {
        repoReady = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!repoReady) return corsResponse({ error: "Repositorio no disponible" }, 500);

    await fetch(
      `https://api.github.com/repos/${destOrg}/${repoName}/collaborators/${username}`,
      {
        method: "PUT",
        headers,
        body: JSON.stringify({ permission: "push" }),
      }
    );

    return corsResponse(
      {
        status: "ok",
        repoUrl: `https://github.com/${destOrg}/${repoName}`,
      },
      200
    );
  } catch (err) {
    return corsResponse({ error: String(err) }, 500);
  }
}

// --------------------------------------------------------------
// GRUPAL: listar equipos
// --------------------------------------------------------------
async function handleListTeams(body: any, env: Env): Promise<Response> {
  const { destOrg } = body;
  if (!destOrg) return corsResponse({ error: "Falta destOrg" }, 400);

  const headers = {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "classroom-worker",
  };

  let allTeams: GitHubTeam[] = [];
  let page = 1;
  let hasNext = true;
  let errorDetail: any = null;

  while (hasNext) {
    const url = `https://api.github.com/orgs/${destOrg}/teams?per_page=100&page=${page}`;
    const res = await fetch(url, { headers });
    if (!res.ok) {
      errorDetail = { status: res.status, text: await res.text() };
      break;
    }
    const teams = (await res.json()) as GitHubTeam[];
    if (!teams.length) break;
    allTeams = allTeams.concat(teams);
    const link = res.headers.get("Link");
    if (!link || !link.includes('rel="next"')) hasNext = false;
    else page++;
  }

  if (errorDetail) {
    return corsResponse({ error: "Error al obtener equipos", detail: errorDetail }, 500);
  }

  const teamsList = allTeams.map((t) => ({
    teamName: t.name,
    teamSlug: t.slug,
    url: t.html_url,
  }));

  return corsResponse({ teams: teamsList }, 200);
}

// --------------------------------------------------------------
// GRUPAL: aceptar asignación (con normalización de acentos + manejo owners)
// --------------------------------------------------------------
async function handleAcceptGroup(body: any, env: Env): Promise<Response> {
  const {
    prefix,
    username,
    destOrg,
    templateOrg,
    templateRepo,
    isPrivate = true,
    mode,
    teamName,
  } = body;

  if (!prefix || !username || !destOrg || !templateOrg || !templateRepo || !mode || !teamName) {
    return corsResponse({ error: "Faltan parámetros requeridos" }, 400);
  }
  if (mode !== "create" && mode !== "join") {
    return corsResponse({ error: "mode debe ser 'create' o 'join'" }, 400);
  }

  const token = env.GITHUB_TOKEN;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "classroom-worker",
  };

  // Normalización del slug: convierte acentos a su letra base, limpia caracteres no válidos
  const teamSlug = teamName
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");

  const repoName = `${prefix}-${teamSlug}`;

  try {
    // 0. Verificar si el usuario es owner de la organización
    let needsInvitation = true;
    const membershipCheck = await fetch(
      `https://api.github.com/orgs/${destOrg}/memberships/${username}`,
      { headers }
    );
    if (membershipCheck.ok) {
      const membership = (await membershipCheck.json()) as any;
      if (membership.role === "admin") {
        needsInvitation = false; // los owners no necesitan invitación
      }
    }
    // Si no es miembro (404) o no es admin, sigue con needsInvitation = true

    // 1. Verificar / crear equipo (catálogo)
    let teamSlugActual = teamSlug;
    let getTeamRes = await fetch(
      `https://api.github.com/orgs/${destOrg}/teams/${teamSlug}`,
      { headers }
    );

    if (getTeamRes.status === 404) {
      if (mode === "join") {
        return corsResponse({ error: `El equipo '${teamName}' no existe` }, 404);
      }
      // Crear equipo
      const createRes = await fetch(`https://api.github.com/orgs/${destOrg}/teams`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: teamName,
          description: `Equipo para el cuatrimestre`,
          privacy: "closed",
        }),
      });
      if (!createRes.ok) {
        const err = await createRes.json();
        return corsResponse({ error: "Error al crear equipo", detail: err }, 500);
      }
      const newTeam = (await createRes.json()) as GitHubTeam;
      teamSlugActual = newTeam.slug;

      // Esperar a que el equipo sea accesible
      let teamReady = false;
      for (let i = 0; i < 10; i++) {
        const check = await fetch(
          `https://api.github.com/orgs/${destOrg}/teams/${teamSlugActual}`,
          { headers }
        );
        if (check.ok) {
          teamReady = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (!teamReady) {
        return corsResponse({ error: "Equipo creado pero no disponible a tiempo" }, 500);
      }
    } else if (getTeamRes.ok) {
      const teamData = (await getTeamRes.json()) as GitHubTeam;
      teamSlugActual = teamData.slug;
    } else {
      return corsResponse({ error: "Error al verificar equipo" }, 500);
    }

    // 2. Verificar / crear repositorio
    let repoExisted = true;
    const checkRepo = await fetch(
      `https://api.github.com/repos/${destOrg}/${repoName}`,
      { headers }
    );
    if (checkRepo.status === 404) {
      repoExisted = false;
    } else if (!checkRepo.ok) {
      return corsResponse({ error: "Error verificando repositorio" }, 500);
    }

    if (!repoExisted) {
      const createRepo = await fetch(
        `https://api.github.com/repos/${templateOrg}/${templateRepo}/generate`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ owner: destOrg, name: repoName, private: isPrivate }),
        }
      );
      if (!createRepo.ok && createRepo.status !== 422) {
        const err = await createRepo.json();
        return corsResponse({ error: "Error creando repositorio", detail: err }, 500);
      }

      let repoReady = false;
      for (let i = 0; i < 20; i++) {
        const check = await fetch(
          `https://api.github.com/repos/${destOrg}/${repoName}`,
          { headers }
        );
        if (check.ok) {
          repoReady = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
      if (!repoReady) {
        return corsResponse({ error: "Repositorio no disponible después de varios intentos" }, 500);
      }
      await new Promise((r) => setTimeout(r, 2000));
    }

    // 3. Asegurar permiso de escritura del equipo sobre el repositorio
    await ensureTeamRepoPermission(env, destOrg, teamSlugActual, repoName, headers);

    // 4. Invitar al alumno como colaborador (si no es owner)
    if (needsInvitation) {
      await fetch(
        `https://api.github.com/repos/${destOrg}/${repoName}/collaborators/${username}`,
        {
          method: "PUT",
          headers,
          body: JSON.stringify({ permission: "push" }),
        }
      ).catch((e) => console.warn("Add collaborator warning:", e));
    }

    return corsResponse(
      {
        success: true,
        repoUrl: `https://github.com/${destOrg}/${repoName}`,
        teamUrl: `https://github.com/orgs/${destOrg}/teams/${teamSlugActual}`,
        alreadyExisted: repoExisted,
        needsInvitation,
      },
      200
    );
  } catch (err) {
    console.error(err);
    return corsResponse({ error: String(err) }, 500);
  }
}

// --------------------------------------------------------------
// Función auxiliar para garantizar permiso del team sobre el repo
// --------------------------------------------------------------
async function ensureTeamRepoPermission(
  env: Env,
  org: string,
  teamSlug: string,
  repoName: string,
  headers: Record<string, string>
): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(
      `https://api.github.com/orgs/${org}/teams/${teamSlug}/repos/${org}/${repoName}`,
      {
        method: "PUT",
        headers,
        body: JSON.stringify({ permission: "push" }),
      }
    );
    if (res.ok) return;
    if (res.status === 404) {
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    const errText = await res.text();
    console.error(`Intento ${attempt + 1} fallido al asignar permiso:`, errText);
    if (attempt === 4) {
      throw new Error(`No se pudo asignar permiso de escritura después de 5 intentos: ${errText}`);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error("No se pudo asignar permiso de escritura después de reintentos");
}