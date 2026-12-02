import { NextRequest, NextResponse } from "next/server";
import { handleGetRunActivities, handlePostRunActivities } from "@/lib/sites/activities-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ projectId: string; runId: string }> },
): Promise<Response> {
  const { projectId, runId } = await params;
  return handleGetRunActivities(req, { projectId, runId });
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ projectId: string; runId: string }> },
): Promise<NextResponse> {
  const { projectId, runId } = await params;
  return handlePostRunActivities(req, { projectId, runId });
}
