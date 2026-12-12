import { IsNotEmpty, IsOptional, IsString, Matches } from 'class-validator';

export class WorkosCallbackDto {
  @IsString()
  @IsNotEmpty()
  code!: string;

  @IsOptional()
  @IsString()
  invitationToken?: string;

  @IsOptional()
  @IsString()
  state?: string;

  @IsString()
  @Matches(/^[a-zA-Z0-9_-]{43}$/)
  codeVerifier!: string;
}
