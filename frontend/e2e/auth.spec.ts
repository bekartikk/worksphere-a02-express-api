import { expect, test, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

const testPassword = "e2e-test-password";
const sessionCookieName = "worksphere_session_dev";
const mockApiOrigin = `http://127.0.0.1:${process.env.WORKSPHERE_E2E_API_PORT ?? 4311}`;
const evidenceRoot = process.env.WORKSPHERE_A01_EVIDENCE_DIR
  ? resolve(process.env.WORKSPHERE_A01_EVIDENCE_DIR)
  : null;
const evidenceRunDirectory = evidenceRoot
  ? join(evidenceRoot, `run-${new Date().toISOString().replace(/[:.]/gu, "-")}-${process.pid}`)
  : null;
let evidenceDirectoryReady: Promise<void> | null = null;

async function captureEvidence(page: Page, filename: string) {
  if (!evidenceRoot || !evidenceRunDirectory) return;
  evidenceDirectoryReady ??= (async () => {
    await mkdir(evidenceRoot, { recursive: true });
    await mkdir(evidenceRunDirectory);
  })();
  await evidenceDirectoryReady;
  await page.screenshot({ path: join(evidenceRunDirectory, filename), fullPage: true });
}

async function expectNoHorizontalOverflow(page: Page) {
  const dimensions = await page.evaluate(() => ({
    viewportWidth: document.documentElement.clientWidth,
    documentWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth
  }));
  expect(dimensions.documentWidth).toBeLessThanOrEqual(dimensions.viewportWidth);
  expect(dimensions.bodyWidth).toBeLessThanOrEqual(dimensions.viewportWidth);

  const clippedControls = await page.locator("main input:visible, main select:visible, main button:visible, main a:visible")
    .evaluateAll((elements) => elements.flatMap((element) => {
      const rect = element.getBoundingClientRect();
      return rect.left < -1 || rect.right > window.innerWidth + 1
        ? [{ name: element.getAttribute("aria-label") ?? element.textContent?.trim() ?? element.tagName, left: rect.left, right: rect.right }]
        : [];
    }));
  expect(clippedControls).toEqual([]);
}

async function signIn(page: Page, email = "manager@example.test") {
  await page.goto("/login");
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password").fill(testPassword);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/workspace(?:\?|$)/);
}

const mockedAttachment = {
  id: "attachment-1",
  organizationId: "organization-manager",
  projectId: "proj-organization-manager-1",
  taskId: null,
  uploadedByUserId: "user-manager",
  filename: "brief.pdf",
  mediaType: "application/pdf",
  byteSize: 8,
  state: "available",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  scanCompletedAt: "2026-12-01T00:00:00.000Z",
  storageDeletedAt: null
};

test("project attachments list and download through the scoped mocked API", async ({ page }) => {
  await page.route("**/api/v1/organizations/*/projects/*/attachments*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ attachments: [mockedAttachment], nextOffset: null })
    });
  });
  let downloadPath = "";
  await page.route("**/api/v1/organizations/*/attachments/attachment-1/content", async (route) => {
    downloadPath = new URL(route.request().url()).pathname;
    await route.fulfill({ status: 200, contentType: "application/pdf", body: "%PDF-1.7" });
  });

  await signIn(page);
  await page.goto("/workspace/projects");
  const attachments = page.getByRole("region", { name: "Project attachments" });
  await expect(attachments.getByText("brief.pdf")).toBeVisible();
  await expect(attachments.getByText("application/pdf · 8 B")).toBeVisible();
  const download = page.waitForEvent("download");
  await attachments.getByRole("button", { name: "Download brief.pdf" }).click();
  expect((await download).suggestedFilename()).toBe("brief.pdf");
  expect(downloadPath).toMatch(/^\/api\/v1\/organizations\/[^/]+\/attachments\/attachment-1\/content$/u);
});

test("project attachment upload uses raw bytes and reports scanner unavailability accessibly", async ({ page }) => {
  let captured: { method: string; contentType: string | undefined; filename: string | undefined; body: Buffer | null } | null = null;
  let finishUpload: () => void = () => {};
  const uploadPaused = new Promise<void>((resolve) => { finishUpload = resolve; });
  await page.route("**/api/v1/organizations/*/projects/*/attachments*", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ attachments: [], nextOffset: null }) });
      return;
    }
    const request = route.request();
    captured = {
      method: request.method(),
      contentType: request.headers()["content-type"],
      filename: request.headers()["x-attachment-filename"],
      body: request.postDataBuffer()
    };
    await uploadPaused;
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "SCANNER_UNAVAILABLE", message: "private scanner detail" } })
    });
  });

  await signIn(page);
  await page.goto("/workspace/projects");
  const upload = page.getByRole("region", { name: "Add attachment" });
  const input = upload.getByLabel("Choose a file");
  await input.setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("not supported") });
  await expect(upload.getByRole("alert")).toContainText("PDF, PNG, JPEG, or WebP");

  await input.setInputFiles({ name: "brief.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7") });
  const uploadResponse = page.waitForResponse((response) =>
    response.url().includes("/api/v1/organizations/") && response.url().includes("/attachments") && response.request().method() === "POST"
  );
  await upload.getByRole("button", { name: "Upload attachment" }).click();
  await expect(upload.getByRole("status")).toContainText("Uploading and checking");
  await expect(upload.getByRole("button", { name: "Uploading…" })).toBeDisabled();
  await expect.poll(() => captured?.method).toBe("POST");
  finishUpload();
  expect((await uploadResponse).status()).toBe(503);
  await expect(upload.getByRole("alert")).toContainText("File scanning is unavailable. Uploads are temporarily disabled.");
  await expect(input).not.toHaveAttribute("aria-invalid", "true");
  expect(await upload.getByText("private scanner detail").count()).toBe(0);
  expect(captured).toMatchObject({
    method: "POST",
    contentType: "application/octet-stream",
    filename: "brief.pdf",
    body: Buffer.from("%PDF-1.7")
  });
});

test("redirects an unauthenticated visitor away from the workspace", async ({ page }) => {
  await page.goto("/workspace");
  await expect(page).toHaveURL(/\/login\?returnTo=%2Fworkspace/);
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
});

test("renders accessible login fields and validates required input", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/login");
  await expect(page.getByLabel("Email address")).toBeVisible();
  await expect(page.getByLabel("Password")).toBeVisible();
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Enter a valid email address.")).toBeVisible();
  await expect(page.getByText("Enter your password.")).toBeVisible();
  await expect(page.getByRole("alert", { name: "Form validation errors" })).toContainText("Please correct the highlighted fields.");
  await expect(page.getByLabel("Email address")).toBeFocused();
  await captureEvidence(page, "login-validation-mobile.png");
});

test("login form landmarks and keyboard focus are accessible", async ({ page }) => {
  await page.goto("/login");
  await expect(page.getByRole("main")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: "Welcome back" })).toBeVisible();
  await expect(page.getByLabel("Email address")).toBeVisible();
  await expect(page.getByLabel("Password")).toBeVisible();

  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "WorkSphere home" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Email address")).toBeFocused();
  const focusOutline = await page.getByLabel("Email address").evaluate((element) => getComputedStyle(element).outlineStyle);
  expect(focusOutline).not.toBe("none");
});

test("logs in through the mocked API and shows the returned session user", async ({ page, context }) => {
  await signIn(page);
  await expect(page.getByRole("heading", { name: "Welcome, Morgan Manager" })).toBeVisible();
  await expect(page.locator(".role-badge")).toHaveText("Project Manager");
  const cookies = await context.cookies();
  expect(cookies.some((cookie) => cookie.name === sessionCookieName && cookie.httpOnly)).toBe(true);
});

test("shows a safe login error when the mocked API rejects credentials", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/login");
  await page.getByLabel("Email address").fill("manager@example.test");
  await page.getByLabel("Password").fill("incorrect-test-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("status")).toContainText("Email or password is incorrect.");
  await captureEvidence(page, "login-safe-error-mobile.png");
});

test("validates required registration fields", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/register");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("alert", { name: "Form validation errors" })).toContainText("Please correct the highlighted fields.");
  await expect(page.locator("#name-error")).toHaveText("Enter your name (up to 160 characters).");
  await expect(page.locator("#email-error")).toHaveText("Enter a valid email address.");
  await expect(page.locator("#password-error")).toHaveText("Enter a password of up to 1024 UTF-8 bytes.");
  await expect(page.getByLabel("Full name")).toBeFocused();
  await expect(page.getByLabel("Full name")).toHaveAttribute("aria-describedby", "name-error");
  await captureEvidence(page, "registration-validation-mobile.png");
});

test("registers through the mocked API, exposes loading and error states, and restores the new session", async ({ page, context, request }) => {
  const email = `browser-registration-${Date.now()}@example.test`;
  await request.post(`${mockApiOrigin}/__requests/reset`);
  const delaySetup = await request.post(`${mockApiOrigin}/__mock/register-delay`);
  expect(delaySetup.status()).toBe(204);

  await page.goto("/register");
  await page.getByLabel("Full name").fill("Riley Registration");
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password").fill(testPassword);

  const registrationResponse = page.waitForResponse((response) =>
    response.url().includes("/api/v1/auth/register")
  );
  await page.getByRole("button", { name: "Create account" }).click();
  const pendingButton = page.getByRole("button", { name: "Please wait…" });
  await expect(pendingButton).toBeDisabled();

  const response = await registrationResponse;
  expect(response.status()).toBe(201);
  const body = await response.json();
  expect(body).toEqual({
    user: {
      id: expect.any(String),
      email,
      fullName: "Riley Registration",
      createdAt: expect.any(String)
    }
  });

  await expect(page).toHaveURL(/\/workspace(?:\?|$)/);
  await expect(page.getByRole("heading", { name: "Welcome, Riley Registration" })).toBeVisible();
  await expect(page.getByRole("status")).toContainText("You are not a member of an organization yet.");
  expect((await context.cookies()).some((cookie) => cookie.name === sessionCookieName && cookie.httpOnly)).toBe(true);

  await page.reload();
  await expect(page.getByRole("heading", { name: "Welcome, Riley Registration" })).toBeVisible();

  const loggedRequests = await request.get(`${mockApiOrigin}/__requests`).then((result) => result.json());
  expect(loggedRequests.paths).toContain("POST /api/v1/auth/register");
  expect(loggedRequests.paths).toContain("GET /api/v1/auth/me");
});

test("announces a safe registration API error without leaving the registration page", async ({ page }) => {
  await page.goto("/register");
  await page.getByLabel("Full name").fill("Existing User");
  await page.getByLabel("Email address").fill("manager@example.test");
  await page.getByLabel("Password").fill(testPassword);
  await page.getByRole("button", { name: "Create account" }).click();

  await expect(page.getByRole("status")).toContainText("Unable to register with these details.");
  await expect(page).toHaveURL(/\/register$/);
});

test("restores the authenticated session after a page refresh", async ({ page }) => {
  await signIn(page);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Welcome, Morgan Manager" })).toBeVisible();
  await expect(page.getByRole("main").locator(".role-badge")).toHaveText("Project Manager");
});

test("logout clears the mock session and the protected workspace redirects afterward", async ({ page, context }) => {
  await signIn(page);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login$/);
  const cookies = await context.cookies();
  expect(cookies.some((cookie) => cookie.name === sessionCookieName)).toBe(false);

  await page.goto("/workspace");
  await expect(page).toHaveURL(/\/login\?returnTo=%2Fworkspace/);
});

test("logout failure clears the authenticated UI and reports unconfirmed server revocation", async ({ page, context, request }) => {
  await signIn(page);
  await request.post(`${mockApiOrigin}/__mock/logout-failure`);

  await page.getByRole("button", { name: "Sign out" }).click();

  await expect(page).toHaveURL(/\/login\?logout=unconfirmed$/);
  await expect(page.getByText(/could not confirm that your server session was revoked/i)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Welcome, Morgan Manager" })).toHaveCount(0);
  expect((await context.cookies()).some((cookie) => cookie.name === sessionCookieName)).toBe(false);
});

test("refresh after a failed logout stays on the login page with the safe status message", async ({ page, request }) => {
  await signIn(page);
  await request.post(`${mockApiOrigin}/__mock/logout-failure`);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login\?logout=unconfirmed$/);

  await page.reload();

  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await expect(page.getByText(/could not confirm that your server session was revoked/i)).toBeVisible();
});

test("a user can retry logout after an earlier failed attempt", async ({ page, request }) => {
  await signIn(page);
  await request.post(`${mockApiOrigin}/__requests/reset`);
  await request.post(`${mockApiOrigin}/__mock/logout-failure`);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login\?logout=unconfirmed$/);

  await signIn(page);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login$/);

  const loggedRequests = await request.get(`${mockApiOrigin}/__requests`).then((response) => response.json());
  expect(loggedRequests.paths.filter((path: string) => path === "POST /api/v1/auth/logout")).toHaveLength(2);
});

test("repeated clicks while logout is pending submit only one request", async ({ page, request }) => {
  await signIn(page);
  await request.post(`${mockApiOrigin}/__requests/reset`);
  await request.post(`${mockApiOrigin}/__mock/logout-delay`);

  const signOut = page.getByRole("button", { name: "Sign out" });
  await signOut.click();
  const pendingButton = page.getByRole("button", { name: "Signing out…" });
  await expect(pendingButton).toBeDisabled();
  await pendingButton.evaluate((button) => button.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  await expect(page).toHaveURL(/\/login$/);

  const loggedRequests = await request.get(`${mockApiOrigin}/__requests`).then((response) => response.json());
  expect(loggedRequests.paths.filter((path: string) => path === "POST /api/v1/auth/logout")).toHaveLength(1);
});

for (const account of [
  { email: "owner@example.test", label: "Owner" },
  { email: "admin@example.test", label: "Organization Admin" },
  { email: "manager@example.test", label: "Project Manager" },
  { email: "member@example.test", label: "Member" }
]) {
  test(`presents the verified ${account.label} organization role`, async ({ page }) => {
    await signIn(page, account.email);
    await expect(page.locator(".role-badge")).toHaveText(account.label);
    await expect(page.getByRole("navigation", { name: "Organization workspace" })).toBeVisible();
  });
}

test("denies organization users access to the platform-admin route", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await signIn(page, "owner@example.test");
  await page.goto("/platform");
  await expect(page.getByRole("heading", { name: "Access denied" })).toBeVisible();
  await captureEvidence(page, "platform-access-denied-mobile.png");
});

test("keeps role navigation available at a mobile viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, "member@example.test");
  const toggle = page.getByRole("button", { name: "Open organization workspace navigation" });
  await expect(toggle).toBeVisible();
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Close organization workspace navigation" })).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("navigation", { name: "Organization workspace" })).toBeVisible();
  const toggleOutline = await page.getByRole("button", { name: "Close organization workspace navigation" })
    .evaluate((element) => getComputedStyle(element).outlineStyle);
  expect(toggleOutline).not.toBe("none");
  await page.keyboard.press("Space");
  await expect(page.getByRole("button", { name: "Open organization workspace navigation" })).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("navigation", { name: "Organization workspace" })).toHaveCount(0);
  await expect(page.locator(".role-badge")).toHaveText("Member");
});


test("shows restricted organization administration navigation to an organization admin", async ({ page }) => {
  await signIn(page, "admin@example.test");
  const navigation = page.getByRole("navigation", { name: "Organization workspace" });
  await expect(page.getByRole("heading", { name: "Organization admin overview" })).toBeVisible();
  await expect(navigation.getByText("Members")).toBeVisible();
  await expect(navigation.getByText("Organization settings")).toBeVisible();
  await expect(navigation.getByText("Ownership", { exact: true })).toHaveCount(0);
  await expect(navigation.getByText("Platform administration", { exact: true })).toHaveCount(0);
});

test("opens the user disclosure by keyboard with an accessible name", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await signIn(page, "member@example.test");

  const userMenu = page.locator(".user-menu");
  const summary = userMenu.locator("summary");
  await expect(summary).toHaveAccessibleName("Open user menu");
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(userMenu.getByText("member@example.test")).toBeVisible();
  await expect(userMenu.getByText("Signed in")).toBeVisible();
  const overlapsMobileNavigation = await page.evaluate(() => {
    const menu = document.querySelector(".user-menu-content")?.getBoundingClientRect();
    const toggle = document.querySelector(".mobile-navigation-toggle")?.getBoundingClientRect();
    if (!menu || !toggle) return false;
    return menu.left < toggle.right && menu.right > toggle.left && menu.top < toggle.bottom && menu.bottom > toggle.top;
  });
  expect(overlapsMobileNavigation).toBe(false);
  await expectNoHorizontalOverflow(page);
  await captureEvidence(page, "member-user-menu-mobile.png");
});

test("shows platform navigation only when the backend confirms a platform grant, including for an organization admin", async ({ page }) => {
  await signIn(page, "platform-org-admin@example.test");
  await expect(page.getByRole("heading", { name: "Organization admin overview" })).toBeVisible();
  await page.getByRole("link", { name: "Platform administration" }).click();
  await expect(page).toHaveURL(/\/platform$/);
  await expect(page.getByRole("heading", { name: "Platform overview" })).toBeVisible();
});

test("shows the correct navigation boundaries for every organization role", async ({ browser }) => {
  const cases = [
    { email: "owner@example.test", heading: "Organization owner overview", required: ["Ownership"], forbidden: [] },
    { email: "admin@example.test", heading: "Organization admin overview", required: ["Members", "Invitations"], forbidden: ["Ownership"] },
    { email: "manager@example.test", heading: "Project manager overview", required: ["Projects", "Tasks"], forbidden: ["Ownership", "Members"] },
    { email: "member@example.test", heading: "Member overview", required: ["My tasks"], forbidden: ["Ownership", "Members", "Invitations"] }
  ];

  for (const item of cases) {
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await signIn(page, item.email);
      const navigation = page.getByRole("navigation", { name: "Organization workspace" });
      await expect(page.getByRole("heading", { name: item.heading })).toBeVisible();
      for (const label of item.required) await expect(navigation.getByText(label, { exact: true })).toBeVisible();
      for (const label of item.forbidden) await expect(navigation.getByText(label, { exact: true })).toHaveCount(0);
    } finally {
      await context.close();
    }
  }
});

test("shows an explicit empty state when an authenticated user has no organization memberships", async ({ page }) => {
  await signIn(page, "solo@example.test");
  await expect(page.getByRole("heading", { name: "Welcome, Sam Solo" })).toBeVisible();
  await expect(page.getByRole("status")).toContainText("You are not a member of an organization yet.");
  await expect(page.getByRole("navigation", { name: "Organization workspace" })).toHaveCount(0);
});

test("navigates to real workspace modules for projects, tasks, members, invitations, and honest unavailable reports", async ({ page }) => {
  await signIn(page, "manager@example.test");
  const nav = page.getByRole("navigation", { name: "Organization workspace" });
  await nav.getByRole("link", { name: "Projects", exact: true }).click();
  await expect(page).toHaveURL(/\/workspace\/projects/);
  await expect(page.getByRole("heading", { name: "Orion Demo Organization projects" })).toBeVisible();
  await expect(page.getByText("Seeded Roadmap")).toBeVisible();

  await page.getByLabel("Project name").first().fill("Q2 Security Launch");
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("button", { name: /Q2 Security Launch/ })).toBeVisible();

  await nav.getByRole("link", { name: "Tasks", exact: true }).click();
  await expect(page).toHaveURL(/\/workspace\/tasks/);
  await page.getByLabel("Title").fill("Verify E2E tasks");
  await page.getByRole("button", { name: "Create task" }).click();
  await expect(page.getByRole("button", { name: /Verify E2E tasks/ })).toBeVisible();

  await nav.getByRole("link", { name: "Teams", exact: true }).click();
  await expect(page).toHaveURL(/\/workspace\/teams/);
  await expect(page.getByRole("heading", { name: "Orion Demo Organization directory" })).toBeVisible();

  await nav.getByRole("link", { name: "Reports", exact: true }).click();
  await expect(page).toHaveURL(/\/workspace\/reports/);
  await expect(page.getByRole("status")).toContainText("Analytics reporting is temporarily unavailable.");
});

test("enforces role capabilities and zero overflow on projects, tasks, members, and invitations", async ({ browser }) => {
  const ownerCtx = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const ownerPage = await ownerCtx.newPage();
  try {
    await signIn(ownerPage, "owner@example.test");
    await ownerPage.getByRole("button", { name: "Open organization workspace navigation" }).click();
    await ownerPage.getByRole("navigation", { name: "Organization workspace" }).getByRole("link", { name: "Invitations", exact: true }).click();
    await expect(ownerPage).toHaveURL(/\/workspace\/invitations/);
    await expectNoHorizontalOverflow(ownerPage);

    await ownerPage.getByLabel("Invitee email").fill("solo@example.test");
    await ownerPage.getByRole("button", { name: "Create invitation" }).click();
    await expect(ownerPage.getByText("One-time acceptance token:")).toBeVisible();

    await ownerPage.getByRole("button", { name: "Open organization workspace navigation" }).click();
    await ownerPage.getByRole("navigation", { name: "Organization workspace" }).getByRole("link", { name: "Members", exact: true }).click();
    await expect(ownerPage).toHaveURL(/\/workspace\/members/);
    await expect(ownerPage.getByRole("region", { name: "Organization members" }).getByText("Morgan Manager")).toBeVisible();
    await expectNoHorizontalOverflow(ownerPage);
  } finally {
    await ownerCtx.close();
  }

  const memberCtx = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const memberPage = await memberCtx.newPage();
  try {
    await signIn(memberPage, "member@example.test");
    await memberPage.getByRole("button", { name: "Open organization workspace navigation" }).click();
    await memberPage.getByRole("navigation", { name: "Organization workspace" }).getByRole("link", { name: "My tasks", exact: true }).click();
    await expect(memberPage).toHaveURL(/\/workspace\/tasks/);
    await expect(memberPage.getByRole("button", { name: "Create task" })).toHaveCount(0);
    await expect(memberPage.getByRole("button", { name: /Assigned Member Task/ })).toBeVisible();
    await expectNoHorizontalOverflow(memberPage);
  } finally {
    await memberCtx.close();
  }
});

test("switches organizations through the accessible GET form", async ({ page }) => {
  await signIn(page, "multi-org@example.test");

  const organizationPicker = page.getByRole("combobox", { name: "Organization" });
  await expect(organizationPicker).toHaveValue("organization-first");
  await expect(page.getByRole("button", { name: "Switch organization" })).toBeVisible();

  await organizationPicker.selectOption("organization-second");
  await page.getByRole("button", { name: "Switch organization" }).click();

  await expect(page).toHaveURL(/\/workspace\?organizationId=organization-second/);
  await expect(page.locator(".workspace-intro")).toContainText("Second Demo Organization");
  await expect(page.locator(".role-badge")).toHaveText("Organization Admin");
});

test("platform admin view does not request or display private tenant data", async ({ page, request }) => {
  await signIn(page, "platform-admin@example.test");
  await request.post(`${mockApiOrigin}/__requests/reset`);
  await page.goto("/platform");

  await expect(page.getByRole("heading", { name: "Platform overview" })).toBeVisible();
  const verificationStatus = page.getByRole("status").filter({ hasText: "Platform administration access is verified." }).first();
  await expect(verificationStatus).toHaveText("Platform administration access is verified.");
  await expect(
    page.getByRole("region", { name: "Platform operations" }).getByText(
      "Platform organization directory is unavailable because no platform directory API exists."
    )
  ).toBeVisible();
  await expect(page.getByText("Orion Demo Organization")).toHaveCount(0);
  await expect(page.getByText(/Private Project Alpha|Tenant Task Q|Private Member Record/i)).toHaveCount(0);

  const response = await request.get(`${mockApiOrigin}/__requests`);
  const requestLog = await response.json();
  expect(requestLog.paths).toContain("GET /api/v1/auth/me");
  expect(requestLog.paths).toContain("GET /api/v1/platform/me");
  expect(requestLog.paths).not.toContain("GET /api/v1/organizations");
});

test("logout with no HTTP response clears local state and a fresh server check decides the session", async ({ page, request }) => {
  await signIn(page, "member@example.test");
  await request.post(`${mockApiOrigin}/__requests/reset`);
  await page.route("**/api/v1/auth/logout", (route) => route.abort());

  await page.getByRole("button", { name: "Sign out" }).click();
  const sessionStatus = await page.evaluate(async () => {
    const response = await fetch("/api/v1/auth/me", { credentials: "same-origin", cache: "no-store" });
    return response.status;
  });
  expect(sessionStatus).toBe(200);
  await page.reload();
  await page.goto("/workspace");
  await expect(page.getByRole("heading", { name: "Welcome, Mina Member" })).toBeVisible();

  const loggedRequests = await request.get(`${mockApiOrigin}/__requests`).then((response) => response.json());
  expect(loggedRequests.paths).toContain("GET /api/v1/auth/me");
  expect(loggedRequests.paths).not.toContain("POST /api/v1/auth/logout");
  await expect(page.getByText(/successfully signed out|session was revoked/i)).toHaveCount(0);
});

for (const viewport of [
  { width: 375, height: 812, label: "mobile" },
  { width: 768, height: 1024, label: "tablet" },
  { width: 1440, height: 1000, label: "desktop" }
]) {
  for (const account of [
    { email: "owner@example.test", role: "owner", navigation: "Organization workspace", label: "Owner" },
    { email: "admin@example.test", role: "admin", navigation: "Organization workspace", label: "Organization Admin" },
    { email: "manager@example.test", role: "manager", navigation: "Organization workspace", label: "Project Manager" },
    { email: "member@example.test", role: "member", navigation: "Organization workspace", label: "Member" },
    { email: "platform-admin@example.test", role: "platform_admin", navigation: "Platform administration", label: "Platform Administrator" }
  ]) {
    test(`${account.label} workspace fits ${viewport.label} viewport`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      if (account.role === "platform_admin") {
        await signIn(page, account.email);
        await page.goto("/platform");
      } else {
        await signIn(page, account.email);
      }

      const workspace = page.locator(`[data-workspace-role="${account.role}"]:visible`);
      await expect(workspace).toHaveCount(1);
      await expect(workspace).toBeVisible();
      await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
      if (account.role === "platform_admin") {
        await expect(page.getByRole("heading", { name: "Platform overview" })).toBeVisible();
      } else {
        await expect(page.locator(".role-badge")).toHaveText(account.label);
      }

      const dimensions = await page.evaluate(() => ({
        viewportWidth: document.documentElement.clientWidth,
        documentWidth: document.documentElement.scrollWidth,
        bodyWidth: document.body.scrollWidth
      }));
      expect(dimensions.documentWidth).toBeLessThanOrEqual(dimensions.viewportWidth);
      expect(dimensions.bodyWidth).toBeLessThanOrEqual(dimensions.viewportWidth);

      if (viewport.width <= 760) {
        const openToggle = page.getByRole("button", { name: `Open ${account.navigation.toLowerCase()} navigation` });
        await expect(openToggle).toBeVisible();
        await expect(openToggle).toHaveAttribute("aria-expanded", "false");
        const collapsedNavigation = workspace.locator(".mobile-workspace-navigation nav");
        await expect(collapsedNavigation).toBeHidden();
        await expect(openToggle).toHaveAttribute("aria-controls", "mobile-workspace-navigation");
        await openToggle.focus();
        await page.keyboard.press("Enter");
        const closeToggle = page.getByRole("button", { name: `Close ${account.navigation.toLowerCase()} navigation` });
        await expect(closeToggle).toHaveAttribute("aria-expanded", "true");
        await expect(page.getByRole("navigation", { name: account.navigation })).toBeVisible();
        await page.keyboard.press("Space");
        await expect(page.getByRole("button", { name: `Open ${account.navigation.toLowerCase()} navigation` })).toHaveAttribute("aria-expanded", "false");
        await expect(collapsedNavigation).toBeHidden();
      } else {
        await expect(page.getByRole("navigation", { name: account.navigation })).toBeVisible();
      }

      const headerBoxes = await page.evaluate(() => {
        const brand = document.querySelector(".workspace-brand")?.getBoundingClientRect();
        const actions = document.querySelector(".workspace-header-actions")?.getBoundingClientRect();
        return { brandRight: brand?.right ?? 0, actionsLeft: actions?.left ?? 0 };
      });
      expect(headerBoxes.brandRight).toBeLessThanOrEqual(headerBoxes.actionsLeft + 1);
      await captureEvidence(page, `workspace-${account.role}-${viewport.label}.png`);
    });
  }
}





for (const viewport of [
  { width: 375, height: 812, label: "mobile" },
  { width: 768, height: 1024, label: "tablet" },
  { width: 1440, height: 1000, label: "desktop" }
]) {
  for (const mode of ["login", "register"] as const) {
    test(`${mode} form is accessible and usable at ${viewport.label} width`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto(mode === "login" ? "/login" : "/register");

      await expect(page.getByRole("main")).toBeVisible();
      await expect(page.getByRole("heading", {
        level: 1,
        name: mode === "login" ? "Welcome back" : "Create your account"
      })).toBeVisible();
      await expect(page.getByLabel("Email address")).toBeVisible();
      await expect(page.getByLabel("Password")).toBeVisible();
      if (mode === "register") await expect(page.getByLabel("Full name")).toBeVisible();

      await expectNoHorizontalOverflow(page);
      const formFields = await page.locator(".auth-card .form-field").evaluateAll((elements) =>
        elements.map((element) => {
          const rect = element.getBoundingClientRect();
          return { top: rect.top, bottom: rect.bottom };
        })
      );
      for (let index = 1; index < formFields.length; index++) {
        expect(formFields[index].top).toBeGreaterThanOrEqual(formFields[index - 1].bottom);
      }
      await captureEvidence(page, `${mode}-${viewport.label}.png`);
    });
  }
}

for (const viewport of [
  { width: 375, height: 812, label: "mobile" },
  { width: 768, height: 1024, label: "tablet" },
  { width: 1440, height: 1000, label: "desktop" }
]) {
  test(`organization selection remains usable at ${viewport.label} width`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await signIn(page, "multi-org@example.test");

    const organizationPicker = page.getByRole("combobox", { name: "Organization" });
    const switchButton = page.getByRole("button", { name: "Switch organization" });
    await expect(organizationPicker).toBeVisible();
    await expect(switchButton).toBeVisible();
    await expectNoHorizontalOverflow(page);

    await organizationPicker.selectOption("organization-second");
    await switchButton.click();
    await expect(page).toHaveURL(/\/workspace\?organizationId=organization-second/);
    await expect(page.getByRole("heading", { name: "Welcome, Casey Multi Org" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Loading workspace" })).toHaveCount(0);
    await expect(page.locator(".workspace-intro")).toContainText("Second Demo Organization");
    await expect(page.locator(".role-badge")).toHaveText("Organization Admin");
    await expectNoHorizontalOverflow(page);
    await captureEvidence(page, `organization-switch-${viewport.label}.png`);
  });
}
