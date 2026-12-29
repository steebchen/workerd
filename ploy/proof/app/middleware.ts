import { NextResponse } from "next/server";
export const runtime = "experimental-edge";
export function middleware() {
	return NextResponse.next();
}
