import { Allow } from 'class-validator';

// The service validates exact nullable prior values and proposed contact
// values. Allow keeps the four explicit fields through the global whitelist.
export class CorrectSupportCustomerContactDto {
  @Allow()
  expectedEmail: string | null;

  @Allow()
  expectedPhone: string | null;

  @Allow()
  email: string | null;

  @Allow()
  phone: string | null;
}
