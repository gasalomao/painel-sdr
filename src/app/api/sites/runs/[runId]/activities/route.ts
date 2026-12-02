import { NextRequest, NextResponse } from "next/server";
import { handleGetRunActivities, handlePostRunActivities } from "@/lib/sites/activities-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ runId: string }> },
): Promise<Response> {
  const { runId } = await params;
  return handleGetRunActivities(req, { runId });
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ runId: string }> },
): Promise<NextResponse> {
  const { runId } = await params;
  return handlePostRunActivities(req, { runId });
}
