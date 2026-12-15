import { NextResponse } from "next/server";
import { fetchGmailBounces } from "@/lib/gmailBounceReader";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const days = Math.min(Math.max(Number(searchParams.get("days")) || 14, 1), 60);
    const bounces = await fetchGmailBounces(days, 30);

    return NextResponse.json({
      success: true,
      count: bounces.length,
      bounces,
      checkedAt: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error("[email-bounces] Error checking Gmail bounces:", error);
    return NextResponse.json(
      {
        success: false,
        error: error.message || "Failed to check Gmail bounce notifications",
      },
      { status: 500 }
    );
  }
}
