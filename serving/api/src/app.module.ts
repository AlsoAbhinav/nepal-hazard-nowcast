import { Module } from '@nestjs/common';
import { NowcastController } from './nowcast.controller';
import { NowcastService } from './nowcast.service';

@Module({
  controllers: [NowcastController],
  providers: [NowcastService],
})
export class AppModule {}
