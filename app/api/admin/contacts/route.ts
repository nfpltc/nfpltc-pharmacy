import { NextRequest, NextResponse } from "next/server"
import { createClient } from "@supabase/supabase-js"
import { requireAdmin } from "@/lib/admin-guard"

function admin() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } }
  )
}

export async function GET() {
  const denied = await requireAdmin(["contacts"])
  if (denied) return denied

  try {
    const { data, error } = await admin().from("contact_submissions").select("*").order("created_at", { ascending: false })
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ submissions: data })
  } catch (err: any) { return NextResponse.json({ error: err.message }, { status: 500 }) }
}

export async function PATCH(req: NextRequest) {
  const denied = await requireAdmin(["contacts"])
  if (denied) return denied

  try {
    const body = await req.json()
    // Accept the id from the query string (how the client sends it) or the body.
    const id = new URL(req.url).searchParams.get("id") || body.id
    if (!id) return NextResponse.json({ error: "ID required" }, { status: 400 })
    const { id: _ignored, ...updates } = body
    updates.updated_at = new Date().toISOString()
    const { data, error } = await admin().from("contact_submissions").update(updates).eq("id", id).select().single()
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ submission: data })
  } catch (err: any) { return NextResponse.json({ error: err.message }, { status: 500 }) }
}

export async function PUT(req: NextRequest) {
  const denied = await requireAdmin(["contacts"])
  if (denied) return denied

  try {
    const { searchParams } = new URL(req.url); const id = searchParams.get("id")
    if (!id) return NextResponse.json({ error: "ID required" }, { status: 400 })
    const body = await req.json(); body.updated_at = new Date().toISOString()
    const { data, error } = await admin().from("contact_submissions").update(body).eq("id", id).select().single()
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ submission: data })
  } catch (err: any) { return NextResponse.json({ error: err.message }, { status: 500 }) }
}

export async function DELETE(req: NextRequest) {
  const denied = await requireAdmin(["contacts"])
  if (denied) return denied

  try {
    const id = new URL(req.url).searchParams.get("id")
    if (!id) return NextResponse.json({ error: "ID required" }, { status: 400 })
    const { error } = await admin().from("contact_submissions").delete().eq("id", id)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ success: true })
  } catch (err: any) { return NextResponse.json({ error: err.message }, { status: 500 }) }
}
