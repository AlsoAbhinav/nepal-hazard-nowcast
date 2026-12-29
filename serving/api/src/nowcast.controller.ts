import { Controller, Get, Query } from '@nestjs/common';
import { NowcastService } from './nowcast.service';

@Controller()
export class NowcastController {
  constructor(private readonly service: NowcastService) {}

  @Get('health')
  health() {
    return this.service.health();
  }

  @Get('api/nowcast')
  nowcast() {
    return this.service.getSnapshot();
  }

  @Get('api/history')
  history(@Query('hours') hours?: string) {
    return this.service.getHistory(hours ? Number(hours) : 48);
  }

  @Get('api/locations')
  locations() {
    return this.service.getLocations();
  }

  @Get('api/model')
  model() {
    return this.service.getSnapshot().then((s) => s.model);
  }

  @Get('api/flood')
  flood() {
    return this.service.getFlood().then((f) => f ?? {});
  }
}
