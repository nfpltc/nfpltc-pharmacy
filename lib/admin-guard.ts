import { NextResponse } from "next/server"
import { cookies } from "next/headers"
import { createServerClient } from "@supabase/ssr"
import { createClient } from "@supabase/supabase-js"

// Server-side permission check for /api/admin/* routes.
//
// The middleware only guards the /admin pages; API routes are not matched by
// it, so every admin route handler must call requireAdmin() itself:
//
//   const denied = await requireAdmin(["social"])
//   if (denied) return denied
//
// Access rules mirror middleware.ts:
//   - not signed in                          -> 401
//   - any admin_users row with role "admin"  -> full access
//   - only deactivated admin_users rows      -> 403
//   - staff                                  -> union of allowed_pages across active rows
//   - no admin_users row, but a customer
//     portal account (profiles row)          -> 403 (customers are never admins)
//   - no admin_users row and no profile      -> legacy admin account, full access
//
// `need`:
//   string[]     -> caller needs at least one of these page keys ([] = any staff)
//   "admin-only" -> caller must be an admin (e.g. user management)

export type AdminNeed = string[] | "admin-only"

export type AdminAccess =
  | { kind: "admin"; email: string; uid: string }
  | { kind: "staff"; email: string; uid: string; pages: Set<string> }
  | { kind: "denied"; status: 401 | 403; reason: string }

function service() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } }
  )
}

export async function getAdminAccess(): Promise<AdminAccess> {
  const store: any = await (cookies() as any)
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        get(name: string) { return store.get(name)?.value },
        set() {},
        remove() {},
      },
    }
  )

  const { data: { user } } = await supabase.auth.getUser()
  if (!user?.email) return { kind: "denied", status: 401, reason: "Not signed in" }

  const sb = service()
  const { data: rows, error } = await sb
    .from("admin_users")
    .select("role, allowed_pages, active")
    .eq("email", user.email)
  if (error) return { kind: "denied", status: 403, reason: "Could not verify permissions" }

  const list = rows || []
  if (list.length === 0) {
    const { data: profile } = await sb.from("profiles").select("id").eq("id", user.id).maybeSingle()
    if (profile) return { kind: "denied", status: 403, reason: "Not an admin account" }
    return { kind: "admin", email: user.email, uid: user.id }
  }

  if (list.some(u => u.role === "admin")) return { kind: "admin", email: user.email, uid: user.id }

  const active = list.filter(u => u.active)
  if (active.length === 0) return { kind: "denied", status: 403, reason: "Account deactivated" }

  const pages = new Set<string>()
  for (const u of active) for (const p of (u.allowed_pages || [])) pages.add(String(p))
  return { kind: "staff", email: user.email, uid: user.id, pages }
}

export function hasAccess(access: AdminAccess, need: AdminNeed): boolean {
  if (access.kind === "denied") return false
  if (access.kind === "admin") return true
  if (need === "admin-only") return false
  if (need.length === 0) return true
  return need.some(k => access.pages.has(k))
}

// Returns a 401/403 response to send back, or null when the caller may proceed.
export async function requireAdmin(need: AdminNeed): Promise<NextResponse | null> {
  try {
    const access = await getAdminAccess()
    if (access.kind === "denied") {
      return NextResponse.json({ error: access.reason }, { status: access.status })
    }
    if (!hasAccess(access, need)) {
      return NextResponse.json({ error: "You don't have access to this page" }, { status: 403 })
    }
    return null
  } catch {
    // Fail closed: an error here must never grant access to admin data.
    return NextResponse.json({ error: "Could not verify permissions" }, { status: 403 })
  }
}
