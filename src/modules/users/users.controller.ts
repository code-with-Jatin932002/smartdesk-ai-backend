import type { Request, Response } from 'express';
import { sendMessage, sendSuccess } from '../../utils/api-response.js';
import { getAuth } from '../../utils/request.js';
import { changePassword } from '../auth/auth.service.js';
import type { ChangePasswordInput, UpdateProfileInput } from './users.schemas.js';
import * as usersService from './users.service.js';

export async function getMe(req: Request, res: Response) {
  sendSuccess(res, await usersService.getProfile(getAuth(req)));
}

export async function updateMe(req: Request, res: Response) {
  sendSuccess(res, await usersService.updateProfile(getAuth(req), req.body as UpdateProfileInput));
}

export async function changeMyPassword(req: Request, res: Response) {
  const { currentPassword, newPassword } = req.body as ChangePasswordInput;
  await changePassword(getAuth(req), currentPassword, newPassword);
  sendMessage(res, 'Password changed. Other sessions have been signed out');
}

export function getMyPermissions(req: Request, res: Response) {
  sendSuccess(res, usersService.getPermissions(getAuth(req)));
}

export async function getMyOrganizations(req: Request, res: Response) {
  sendSuccess(res, await usersService.listMyOrganizations(getAuth(req)));
}
