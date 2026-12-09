/**
 * Expense Controller
 * ------------------
 * Purpose : Expense request automation (weekly Mon–Sat cycle)
 * Used by : MOBILE (request, manager approval) / ADMIN PANEL (approval, config) / ERP (export)
 */

import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiBody, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';

import { FeatureFlag } from 'src/core/decorators/feature-flag.decorator';
import { BackOfficeOnly } from 'src/core/decorators/back-office-only.decorator';
import {
  ApiInternalErrorResponse,
  ApiNotFoundResponse,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from 'src/core/swagger/api-error.response.swagger';
import {
  API_MODULE,
  API_MODULE_ENABLE_KEYS,
  V1,
} from 'src/shared/constants/api.constants';

import { ExpenseService } from './expense.service';
import {
  AssignEmployeeRateDto,
  CreateExpenseRateDto,
  EmployeeRateQueryDto,
  ExpenseCycleDto,
  ExpenseCycleQueryDto,
  ExpenseDecisionDto,
  ExpenseQueryDto,
  ReplaceWithdrawalChargesDto,
  UpdateExpenseRateDto,
  UpdateExpenseStatusDto,
} from './dto/expense.dto';

@ApiTags('Expense')
@FeatureFlag(API_MODULE_ENABLE_KEYS.EXPENSE)
@ApiUnauthorizedResponse()
@ApiUnprocessableEntityResponse()
@ApiInternalErrorResponse()
@Controller({ path: API_MODULE.EXPENSE, version: V1 })
export class ExpenseController {
  constructor(private readonly service: ExpenseService) {}

  /* ================= APP ================= */

  @Get('cycles')
  @ApiOperation({
    summary: 'Cycles (Week 1, 2 …) of a month still open for a request',
  })
  async getCycles(@Query() query: ExpenseCycleQueryDto) {
    return this.service.getCycles(query);
  }

  @Get('preview')
  @ApiOperation({ summary: 'Preview the expense request of a cycle (no save)' })
  async preview(@Query() query: ExpenseCycleDto) {
    return this.service.preview(query);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Raise the expense request of a cycle' })
  @ApiBody({ type: ExpenseCycleDto, required: false })
  async create(@Body() dto: ExpenseCycleDto) {
    return this.service.create(dto ?? {});
  }

  @Get('me')
  @ApiOperation({ summary: 'My expense requests' })
  async findMine(@Query() query: ExpenseQueryDto) {
    return this.service.findMine(query);
  }

  @Get('me/:expenseId')
  @ApiOperation({ summary: 'One of my expense requests' })
  @ApiNotFoundResponse()
  @ApiParam({ name: 'expenseId' })
  async findMineById(@Param('expenseId') expenseId: string) {
    return this.service.findMineById(expenseId);
  }

  /* ================= MANAGER (APP) ================= */

  @Get('team')
  @ApiOperation({ summary: 'Expense requests of my team' })
  async findTeam(@Query() query: ExpenseQueryDto) {
    return this.service.findTeam(query);
  }

  @Get('team/:expenseId')
  @ApiOperation({ summary: 'One expense request of my team' })
  @ApiNotFoundResponse()
  @ApiParam({ name: 'expenseId' })
  async findTeamById(@Param('expenseId') expenseId: string) {
    return this.service.findTeamById(expenseId);
  }

  @Patch('team/:expenseId/approve')
  @ApiOperation({ summary: 'Approve a pending request of my team' })
  @ApiParam({ name: 'expenseId' })
  @ApiBody({ type: ExpenseDecisionDto, required: false })
  async approveTeam(
    @Param('expenseId') expenseId: string,
    @Body() dto: ExpenseDecisionDto,
  ) {
    return this.service.approveTeam(expenseId, dto ?? {});
  }

  @Patch('team/:expenseId/reject')
  @ApiOperation({
    summary: 'Reject a pending request of my team (reason required)',
  })
  @ApiParam({ name: 'expenseId' })
  @ApiBody({ type: ExpenseDecisionDto })
  async rejectTeam(
    @Param('expenseId') expenseId: string,
    @Body() dto: ExpenseDecisionDto,
  ) {
    return this.service.rejectTeam(expenseId, dto ?? {});
  }

  /* ================= REFERENCE TABLES ================= */

  @Get('config/rates')
  @ApiOperation({ summary: 'Per day values (with mapped employee count)' })
  async getRates() {
    return this.service.getRates();
  }

  @BackOfficeOnly()
  @Post('config/rates')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Add a per day value' })
  @ApiBody({ type: CreateExpenseRateDto })
  async createRate(@Body() dto: CreateExpenseRateDto) {
    return this.service.createRate(dto);
  }

  @BackOfficeOnly()
  @Patch('config/rates/:rateId')
  @ApiOperation({ summary: 'Update a per day value' })
  @ApiNotFoundResponse()
  @ApiParam({ name: 'rateId' })
  @ApiBody({ type: UpdateExpenseRateDto })
  async updateRate(
    @Param('rateId') rateId: string,
    @Body() dto: UpdateExpenseRateDto,
  ) {
    return this.service.updateRate(rateId, dto);
  }

  @BackOfficeOnly()
  @Delete('config/rates/:rateId')
  @ApiOperation({ summary: 'Delete an unmapped per day value' })
  @ApiNotFoundResponse()
  @ApiParam({ name: 'rateId' })
  async deleteRate(@Param('rateId') rateId: string) {
    return this.service.deleteRate(rateId);
  }

  @BackOfficeOnly()
  @Get('config/employee-rates')
  @ApiOperation({ summary: 'Employees with their per day value mapping' })
  async getEmployeeRates(@Query() query: EmployeeRateQueryDto) {
    return this.service.getEmployeeRates(query);
  }

  @BackOfficeOnly()
  @Put('config/employee-rates')
  @ApiOperation({ summary: 'Map employees to a per day value' })
  @ApiBody({ type: AssignEmployeeRateDto })
  async assignEmployeeRate(@Body() dto: AssignEmployeeRateDto) {
    return this.service.assignEmployeeRate(dto);
  }

  @Get('config/withdrawal-charges')
  @ApiOperation({ summary: 'Withdrawal charge slabs' })
  async getWithdrawalCharges() {
    return this.service.getWithdrawalCharges();
  }

  @BackOfficeOnly()
  @Put('config/withdrawal-charges')
  @ApiOperation({ summary: 'Replace withdrawal charge slabs' })
  @ApiBody({ type: ReplaceWithdrawalChargesDto })
  async replaceWithdrawalCharges(@Body() dto: ReplaceWithdrawalChargesDto) {
    return this.service.replaceWithdrawalCharges(dto);
  }

  /* ================= ADMIN / ERP ================= */

  @BackOfficeOnly()
  @Get('erp-export')
  @ApiOperation({ summary: 'ERP field-mapped export (default: APPROVED)' })
  async erpExport(@Query() query: ExpenseQueryDto) {
    return this.service.erpExport(query);
  }

  @BackOfficeOnly()
  @Get()
  @ApiOperation({ summary: 'List expense requests' })
  async findAll(@Query() query: ExpenseQueryDto) {
    return this.service.findAll(query);
  }

  @Get(':expenseId')
  @ApiNotFoundResponse()
  @ApiParam({ name: 'expenseId' })
  async findOne(@Param('expenseId') expenseId: string) {
    return this.service.findByExpenseId(expenseId);
  }

  @BackOfficeOnly()
  @Patch(':expenseId/status')
  @ApiOperation({ summary: 'Approve / reject / mark synced to ERP' })
  @ApiParam({ name: 'expenseId' })
  @ApiBody({ type: UpdateExpenseStatusDto })
  async updateStatus(
    @Param('expenseId') expenseId: string,
    @Body() dto: UpdateExpenseStatusDto,
  ) {
    return this.service.updateStatus(expenseId, dto);
  }

  @BackOfficeOnly()
  @Delete(':expenseId')
  @ApiParam({ name: 'expenseId' })
  async delete(@Param('expenseId') expenseId: string) {
    return this.service.delete(expenseId);
  }
}
