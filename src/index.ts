export interface Env {
  GITHUB_TOKEN: string;
  DEFAULT_TOTP_SECRET?: string;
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

// --------------------------------------------------------------
// TOTP Utilities (sin dependencias externas)
// --------------------------------------------------------------
const base32Chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32ToBytes(base32: string): Uint8Array {
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (let i = 0; i < base32.length; i++) {
    const idx = base32Chars.indexOf(base32[i].toUpperCase());
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(bytes);
}

async function generateTOTP(secretBase32: string, timestamp: number = Date.now()): Promise<string> {
  const key = base32ToBytes(secretBase32);
  const counter = BigInt(Math.floor(timestamp / 1000 / 30));

  const counterBytes = new Uint8Array(8);

  let temp = counter;

  for (let i = 7; i >= 0; i--) {
    counterBytes[i] = Number(temp & 0xffn);
    temp >>= 8n;
  }
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    key,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  );
  const hmac = await crypto.subtle.sign('HMAC', cryptoKey, counterBytes);
  const hash = new Uint8Array(hmac);
  const offset = hash[hash.length - 1] & 0xf;
  const code =
    ((hash[offset] & 0x7f) << 24) |
    ((hash[offset + 1] & 0xff) << 16) |
    ((hash[offset + 2] & 0xff) << 8) |
    (hash[offset + 3] & 0xff);
  const digits = code % 1000000;
  return digits.toString().padStart(6, '0');
}

async function verifyTOTP(
  token: string,
  secretBase32: string
): Promise<boolean> {
  const expected = await generateTOTP(secretBase32)

  return expected === token
}

// --------------------------------------------------------------
// HANDLERS
// --------------------------------------------------------------

async function handleIndividual(body: any, env: Env): Promise<Response> {
  const { template, templateOrg, destOrg, username, prefix, isPrivate, totpCode, totpSecret } = body;

  // Validación TOTP
  if (totpCode) {
    const secret = totpSecret || env.DEFAULT_TOTP_SECRET;
    if (!secret) {
      return corsResponse({ error: "TOTP requerido pero no configurado" }, 400);
    }
    const isValid = await verifyTOTP(totpCode, secret);
    if (!isValid) {
      return corsResponse({ error: "Código TOTP inválido" }, 400);
    }
  }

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
    totpCode,
    totpSecret,
  } = body;

  // Validación TOTP
  if (totpCode) {
    const secret = totpSecret || env.DEFAULT_TOTP_SECRET;
    if (!secret) {
      return corsResponse({ error: "TOTP requerido pero no configurado" }, 400);
    }
    const isValid = await verifyTOTP(totpCode, secret);
    if (!isValid) {
      return corsResponse({ error: "Código TOTP inválido" }, 400);
    }
  }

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

  const teamSlug = teamName
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");

  const repoName = `${prefix}-${teamSlug}`;

  try {
    let needsInvitation = true;
    const membershipCheck = await fetch(
      `https://api.github.com/orgs/${destOrg}/memberships/${username}`,
      { headers }
    );
    if (membershipCheck.ok) {
      const membership = (await membershipCheck.json()) as any;
      if (membership.role === "admin") {
        needsInvitation = false;
      }
    }

    let teamSlugActual = teamSlug;
    let getTeamRes = await fetch(
      `https://api.github.com/orgs/${destOrg}/teams/${teamSlug}`,
      { headers }
    );

    if (getTeamRes.status === 404) {
      if (mode === "join") {
        return corsResponse({ error: `El equipo '${teamName}' no existe` }, 404);
      }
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

    await ensureTeamRepoPermission(env, destOrg, teamSlugActual, repoName, headers);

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