export interface SafeUser {
  id: string;
  email: string;
  fullName: string;
  createdAt: string;
}

export type OrganizationRole = "owner" | "admin" | "manager" | "member";

export interface OrganizationSummary {
  id: string;
  name: string;
  slug: string;
  role: OrganizationRole;
  createdAt: string;
}

export interface LoginValues {
  email: string;
  password: string;
}

export interface RegistrationValues extends LoginValues {
  name: string;
}

export interface FieldErrors {
  name?: string;
  email?: string;
  password?: string;
}

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string);
}

export function validateLogin(values: LoginValues): FieldErrors;
export function validateRegistration(values: RegistrationValues): FieldErrors;
export function register(values: RegistrationValues): Promise<{ user: SafeUser }>;
export function login(values: LoginValues): Promise<{ user: SafeUser }>;
export function logout(): Promise<void>;
export function getCurrentUser(): Promise<
  { status: "authenticated"; user: SafeUser } | { status: "unauthenticated" }
>;
export function discoverOrganizations(): Promise<OrganizationSummary[]>;
