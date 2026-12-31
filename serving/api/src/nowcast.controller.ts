import { Controller, Get, Query, StreamableFile } from '@nestjs/common';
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

  @Get('api/air/nepal')
  nepalAir() {
    return this.service.getNepalAir();
  }

  @Get('api/rain/nepal')
  nepalRain() {
    return this.service.getNepalRain();
  }

  @Get('api/brief.pdf')
  async briefPdf(): Promise<StreamableFile> {
    const buffer = await this.service.getDailyBriefPdf();
    return new StreamableFile(buffer, {
      type: 'application/pdf',
      disposition: 'inline; filename="nepal-safety-watch-brief.pdf"',
    });
  }
}
